import { Client } from 'pg';
import { asOwner, createTestApp, PASSWORD, Session, TestApp } from './helpers';

const answer = (r: { status: number; body: { code?: string } }) => [r.status, r.body.code];
const REUSED = [401, 'refresh_reuse_detected'];
const INVALID = [401, 'invalid_refresh_token'];

describe('Renouvellement de session', () => {
  let t: TestApp;
  let owner: Session;
  let phone: Session & { refreshToken: string };

  beforeAll(async () => { t = await createTestApp(); });
  afterAll(async () => { await t.app.close(); });
  beforeEach(async () => {
    owner = await t.registerCompany();
    phone = await signIn(owner);
  });

  const opened = (body: { accessToken: string; refreshToken: string }) => ({ ...t.session(body.accessToken), refreshToken: body.refreshToken });
  const emailOf = async (s: Session) => (await t.get('/me', s)).body.user.email as string;
  const signIn = async (s: Session) => opened((await t.http.post('/auth/login').send({ email: await emailOf(s), password: PASSWORD })).body);
  const refresh = (s: { refreshToken: string }) => t.http.post('/auth/refresh').send({ refreshToken: s.refreshToken });
  const renew = async (s: { refreshToken: string }) => {
    const r = await refresh(s);
    expect(r.status).toBe(200);
    return opened(r.body);
  };
  /** Le renouvellement date de plus de 30 secondes : ce n'est plus un appel simultané. */
  const later = (s: Session) => asOwner("update platform.device_session set revoked_at = revoked_at - interval '31 seconds' where id = $1", [s.ctx.sessionId]);
  const live = async (s: Session) => (await asOwner<{ id: string }>(`
    select id from platform.device_session where revoked_at is null
      and token_family = (select token_family from platform.device_session where id = $1)`, [s.ctx.sessionId])).map((r) => r.id);

  describe('réponse perdue', () => {
    it('même longtemps après, l\'ancien jeton rend une session, et celle jamais reçue est fermée', async () => {
      const lost = await renew(phone);
      await later(phone);
      const again = await renew(phone);
      expect((await t.get('/me', again)).status).toBe(200);
      expect((await t.get('/me', lost)).status).toBe(401);
      expect(await live(phone)).toEqual([again.ctx.sessionId]);
      expect(await renew(again)).toBeTruthy();
    });

    it('perdue plusieurs fois de suite', async () => {
      for (let i = 0; i < 3; i++) { await renew(phone); await later(phone); }
      const s = await renew(phone);
      expect((await t.get('/me', s)).status).toBe(200);
      expect(await live(phone)).toHaveLength(1);
    });

    it('la session écartée réapparaît : copie détectée, tout l\'appareil est fermé', async () => {
      const copied = await renew(phone);
      await later(phone);
      const mine = await renew(phone);
      expect(answer(await refresh(copied))).toEqual(REUSED);
      expect((await t.get('/me', mine)).status).toBe(401);
      expect((await t.get('/me', owner)).status).toBe(200); // l'autre appareil n'est pas touché
    });

    it('jeton d\'origine expiré : plus de nouvel essai', async () => {
      await renew(phone);
      await later(phone);
      await asOwner("update platform.device_session set expires_at = now() - interval '1 second' where id = $1", [phone.ctx.sessionId]);
      expect(answer(await refresh(phone))).toEqual(REUSED);
    });
  });

  describe('jeton copié', () => {
    it('la nouvelle session a servi : ancien jeton refusé après 30 secondes, tout l\'appareil est fermé', async () => {
      const next = await renew(phone);
      expect((await t.get('/me', next)).status).toBe(200);
      await later(phone);
      expect(answer(await refresh(phone))).toEqual(REUSED);
      expect((await t.get('/me', next)).status).toBe(401);
      expect(answer(await refresh(next))).toEqual(INVALID);
      expect((await t.get('/me', owner)).status).toBe(200);
    });

    it('une requête refusée (abonnement terminé) compte aussi comme une utilisation', async () => {
      const next = await renew(phone);
      await asOwner("update billing.subscription set status = 'expired', trial_ends_at = now() - interval '30 days' where company_id = $1", [owner.ctx.companyId]);
      expect((await t.get('/employees', next)).status).toBe(402);
      await later(phone);
      expect(answer(await refresh(phone))).toEqual(REUSED);
    });

    it('session suivante déjà renouvelée : refusé même dans les 30 secondes', async () => {
      await renew(await renew(phone));
      expect(answer(await refresh(phone))).toEqual(REUSED);
      expect(await live(phone)).toEqual([]);
    });

    it('copie utilisée dans les 30 secondes : découverte au renouvellement suivant', async () => {
      const mine = await renew(phone);
      await t.get('/me', mine);
      const thief = await renew(phone);
      const mineNext = await renew(mine);
      expect((await t.get('/me', thief)).status).toBe(401); // une seule session par appareil
      expect(answer(await refresh(thief))).toEqual(REUSED);
      expect((await t.get('/me', mineNext)).status).toBe(401);
    });
  });

  describe('appels simultanés', () => {
    it('tous réussissent, un seul appareil est affiché, et le suivant ne garde qu\'une session', async () => {
      const all = await Promise.all(Array.from({ length: 5 }, () => refresh(phone)));
      expect(all.map((r) => r.status)).toEqual([200, 200, 200, 200, 200]);
      const sessions = all.map((r) => opened(r.body));
      for (const s of sessions) expect((await t.get('/me', s)).status).toBe(200);
      const { devices } = (await t.get('/me/devices', sessions[2])).body;
      expect(devices).toHaveLength(2);
      expect(devices[0].current).toBe(true);
      const next = await renew(sessions[2]);
      expect(await live(phone)).toEqual([next.ctx.sessionId]);
    });

    it('se déconnecter ferme aussi les sessions sœurs, et rien ne les rouvre', async () => {
      const [a, b] = (await Promise.all([refresh(phone), refresh(phone)])).map((r) => opened(r.body));
      expect((await t.post('/auth/logout', a)).status).toBe(204);
      expect((await t.get('/me', b)).status).toBe(401);
      expect((await refresh(phone)).status).toBe(401);
      expect(answer(await refresh(b))).toEqual(INVALID);
    });
  });

  describe('une session fermée ne revit pas', () => {
    it('mot de passe changé : l\'ancien jeton du même appareil est refusé, même dans les 30 secondes', async () => {
      const s = await renew(phone);
      expect((await t.post('/auth/change-password', s, { currentPassword: PASSWORD, newPassword: 'Autre-Mot-De-Passe-77' })).status).toBe(204);
      expect((await t.get('/me', s)).status).toBe(200);
      expect((await refresh(phone)).status).toBe(401);
    });

    it('appareil déconnecté à distance, ou appartenance terminée', async () => {
      await renew(phone);
      const [other] = (await t.get('/me/devices', owner)).body.devices.filter((d: { current: boolean }) => !d.current);
      expect((await t.del(`/me/devices/${other.id}`, owner)).status).toBe(204);
      expect((await refresh(phone)).status).toBe(401);

      const hr = await t.addMember(owner, 'hr_manager');
      const theirs = await signIn(hr);
      await renew(theirs);
      expect((await t.post(`/employees/${hr.employeeId}/archive`, owner)).status).toBe(200);
      expect((await refresh(theirs)).status).toBe(401);
      expect(await live(theirs)).toEqual([]);
    });

    it('fermeture au même instant : le renouvellement attend, puis est refusé', async () => {
      const db = new Client({ connectionString: process.env.MIGRATION_DATABASE_URL });
      await db.connect();
      try {
        await db.query('begin');
        await db.query('update platform.user_account set updated_at = now() where id = $1', [phone.ctx.userId]);
        const pending = refresh(phone).then((r) => r);
        await new Promise((r) => setTimeout(r, 300));
        await db.query("update platform.device_session set revoked_at = now(), revoked_reason = 'password_reset' where user_id = $1 and revoked_at is null", [phone.ctx.userId]);
        await db.query('commit');
        expect(answer(await pending)).toEqual(INVALID);
        expect(await live(phone)).toEqual([]);
      } finally { await db.end(); }
    });

    it('déconnexion à distance et renouvellement lancés ensemble : jamais de session restante', async () => {
      for (let i = 0; i < 8; i++) {
        const s = await signIn(owner);
        const [{ token_family: family }] = await asOwner<{ token_family: string }>('select token_family from platform.device_session where id = $1', [s.ctx.sessionId]);
        const [closed] = await Promise.all([t.del(`/me/devices/${family}`, owner), refresh(s)]);
        expect(closed.status).toBe(204);
        expect(await live(s)).toEqual([]);
      }
    });
  });

  it('garde la personne, l\'entreprise et la double authentification ; l\'API ne lit pas les sessions d\'un autre', async () => {
    await asOwner('update platform.device_session set mfa_verified_at = now() where id = $1', [phone.ctx.sessionId]);
    await renew(phone);
    await later(phone);
    const s = await renew(phone);
    expect({ ...s.ctx, sessionId: '' }).toEqual({ ...phone.ctx, sessionId: '' });
    const [row] = await asOwner<{ kept: boolean }>(`
      select abs(extract(epoch from n.mfa_verified_at - o.mfa_verified_at)) < 0.001 as kept from platform.device_session n join platform.device_session o on o.id = n.rotated_from where n.id = $1`, [s.ctx.sessionId]);
    expect(row.kept).toBe(true);

    const stranger = await t.registerCompany();
    expect((await t.get('/me/devices', stranger)).body.devices).toHaveLength(1);
    expect(answer(await refresh({ refreshToken: 'x'.repeat(43) }))).toEqual(INVALID);
  });
});
