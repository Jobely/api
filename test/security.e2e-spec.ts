import { sql } from 'kysely';
import { asOwner, createTestApp, PASSWORD, Session, TestApp } from './helpers';
import { currentStep, totpCode } from '../src/common/totp';
import { NotificationPurgeService } from '../src/notifications/notification-purge.service';
import { pushText } from '../src/notifications/push-text';

const answer = (r: { status: number; body: { code?: string } }) => [r.status, r.body.code];
const fromBase32 = (s: string) => {
  const bits = [...s].map((c) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c).toString(2).padStart(5, '0')).join('');
  return Buffer.from((bits.match(/.{8}/g) ?? []).map((b) => parseInt(b, 2)));
};

describe('Sécurité de l\'entreprise, appareils et journal', () => {
  let t: TestApp;
  let owner: Session;

  beforeAll(async () => { t = await createTestApp(); });
  afterAll(async () => { await t.app.close(); });
  beforeEach(async () => { t.mailer.sent = []; owner = await t.registerCompany(); });

  const password = async (s: Session) => expect((await t.post('/auth/confirm-password', s, { password: PASSWORD })).status).toBe(204);
  const enable = async (s: Session) => {
    await password(s);
    const secret = fromBase32((await t.post('/me/mfa/setup', s)).body.secret);
    expect((await t.post('/me/mfa/confirm', s, { code: totpCode(secret, currentStep()) })).status).toBe(200);
  };
  const policy = (mfaRequired: string, s = owner) => t.put('/security', s, { mfaRequired });
  /** La règle a été posée il y a `days` jours. */
  const since = (days: number) => asOwner('update platform.security_policy set since = now() - make_interval(days => $2) where company_id = $1', [owner.ctx.companyId, days]);
  const arrivedLongAgo = async () => {
    await asOwner("update platform.membership set activated_at = now() - interval '90 days' where company_id = $1", [owner.ctx.companyId]);
    await asOwner("update iam.role_assignment set created_at = now() - interval '90 days' where company_id = $1", [owner.ctx.companyId]);
  };
  const emailOf = async (s: Session) => (await t.get('/me', s)).body.user.email as string;
  const signIn = async (s: Session, label = 'android') => {
    const r = await t.http.post('/auth/login').set('x-device-label', label).send({ email: await emailOf(s), password: PASSWORD });
    expect(r.body.status).toBe('authenticated');
    return { ...t.session(r.body.accessToken), refreshToken: r.body.refreshToken as string };
  };
  const kinds = async (s: Session) => (await t.get('/notifications', s)).body.items.map((n: { kind: string }) => n.kind);

  describe('protection exigée par l\'entreprise', () => {
    it('réservée au propriétaire, déjà protégé lui-même, avec son mot de passe', async () => {
      const hr = await t.addMember(owner, 'hr_manager');
      const finance = await t.addMember(owner, 'finance_manager');
      for (const s of [hr, finance]) {
        expect(answer(await t.get('/security', s))).toEqual([403, 'permission_denied']);
        expect(answer(await policy('all', s))).toEqual([403, 'permission_denied']);
      }
      const [{ n }] = await asOwner<{ n: number }>("select count(*)::int as n from audit.audit_log where company_id = $1 and action = 'access.denied'", [owner.ctx.companyId]);
      expect(n).toBe(4);

      expect((await t.get('/security', owner)).body).toMatchObject({ mfaRequired: 'off', members: expect.arrayContaining([expect.objectContaining({ enabled: false, deadline: null })]) });
      expect(answer(await policy('all'))).toEqual([403, 'password_confirmation_required']);
      await password(owner);
      expect(answer(await policy('all'))).toEqual([409, 'mfa_enable_first']);
      expect(answer(await policy('tous'))).toEqual([400, 'validation_error']);
      await enable(owner);
      expect((await policy('all')).body.mfaRequired).toBe('all');
    });

    it('« sensibles » : paie et finance concernées et prévenues, pas les autres', async () => {
      const payroll = await t.addMember(owner, 'payroll_manager');
      const employee = await t.addMember(owner, 'employee');
      await enable(owner);
      const r = await policy('sensitive');
      const deadline = Date.parse((await t.get('/me', payroll)).body.mfa.deadline);
      expect(Math.abs(deadline - Date.now() - 7 * 86_400_000)).toBeLessThan(60_000);
      expect((await t.get('/me', employee)).body.mfa).toEqual({ enabled: false, recoveryCodesLeft: 0, deadline: null, setupRequired: false });
      expect(r.body.members.find((m: { id: string }) => m.id === employee.employeeId).deadline).toBeNull();
      expect(await kinds(payroll)).toEqual(['security.mfa_required']);
      expect(await kinds(employee)).toEqual([]);
      expect(await kinds(owner)).not.toContain('security.mfa_required');
      await policy('sensitive'); // même règle : ni nouveau délai, ni nouvelle notification
      expect(await kinds(payroll)).toHaveLength(1);
    });

    it('délai dépassé : seule la sécurité de son compte reste ouverte, jusqu\'à l\'activation', async () => {
      const employee = await t.addMember(owner, 'employee');
      await enable(owner);
      await policy('all');
      await arrivedLongAgo();
      await since(6);
      expect((await t.get('/notifications', employee)).status).toBe(200);
      await since(8);
      expect(answer(await t.get('/notifications', employee))).toEqual([403, 'mfa_setup_required']);
      expect((await t.get('/me', employee)).body.mfa.setupRequired).toBe(true);
      expect((await t.get('/me/devices', employee)).status).toBe(200);
      expect((await t.get('/notifications', owner)).status).toBe(200); // déjà protégé
      await enable(employee);
      expect((await t.get('/notifications', employee)).status).toBe(200);
      expect((await t.get('/me', employee)).body.mfa.setupRequired).toBe(false);
    });

    it('nouvelle arrivée ou nouvelle responsabilité : 7 jours à partir de ce moment', async () => {
      await enable(owner);
      await policy('sensitive');
      await since(60);
      const late = await t.addMember(owner, 'finance_manager');
      expect((await t.get('/notifications', late)).status).toBe(200);
      const employee = await t.addMember(owner, 'employee');
      await arrivedLongAgo();
      expect(answer(await t.get('/notifications', late))).toEqual([403, 'mfa_setup_required']);
      expect((await t.put(`/roles/employees/${employee.employeeId}`, owner, { roles: ['payroll_manager'] })).status).toBe(200);
      expect((await t.get('/me', employee)).body.mfa.setupRequired).toBe(false);
      expect((await t.get('/notifications', employee)).status).toBe(200);
    });

    it('n\'a aucun effet dans une autre entreprise ; la retirer débloque aussitôt', async () => {
      const employee = await t.addMember(owner, 'employee');
      const stranger = await t.registerCompany();
      await enable(owner);
      await policy('all');
      await arrivedLongAgo();
      await since(30);
      expect((await t.get('/me', stranger)).body.mfa.deadline).toBeNull();
      expect((await t.get('/security', stranger)).body.mfaRequired).toBe('off');
      expect((await t.get('/notifications', employee)).status).toBe(403);
      await policy('off');
      expect((await t.get('/notifications', employee)).status).toBe(200);
    });
  });

  describe('téléphone et codes perdus', () => {
    const reset = (id: string, s = owner) => t.post(`/security/employees/${id}/mfa-reset`, s);

    it('le propriétaire réinitialise : sessions fermées, personne prévenue, opération tracée', async () => {
      const payroll = await t.addMember(owner, 'payroll_manager');
      const address = await emailOf(payroll);
      await enable(payroll);
      expect(answer(await reset(payroll.employeeId))).toEqual([403, 'password_confirmation_required']);
      await password(owner);
      t.mailer.sent = [];
      expect((await reset(payroll.employeeId)).status).toBe(204);
      expect(answer(await t.get('/me', payroll))).toEqual([401, 'session_revoked']);
      expect(t.mailer.sent.map((m) => m.to.email)).toEqual([address]);
      const login = await t.http.post('/auth/login').send({ email: address, password: PASSWORD });
      expect(login.body.status).toBe('authenticated');
      expect(await kinds(t.session(login.body.accessToken))).toContain('security.mfa_reset');
      const [log] = await asOwner<{ details: object }>("select details from audit.audit_log where company_id = $1 and action = 'account.mfa_reset'", [owner.ctx.companyId]);
      expect(log.details).toEqual({ by: 'owner' });
      expect(answer(await reset(payroll.employeeId))).toEqual([409, 'mfa_not_enabled']);
    });

    it('ni les RH, ni une autre entreprise', async () => {
      const hr = await t.addMember(owner, 'hr_manager');
      const payroll = await t.addMember(owner, 'payroll_manager');
      const stranger = await t.registerCompany();
      await enable(payroll);
      await password(hr);
      await password(stranger);
      expect(answer(await reset(payroll.employeeId, hr))).toEqual([403, 'permission_denied']);
      expect(answer(await reset(payroll.employeeId, stranger))).toEqual([404, 'employee_not_found']);
      expect((await t.get('/me', payroll)).body.mfa.enabled).toBe(true);
    });

    it('un propriétaire, ou une personne présente dans une autre entreprise : par l\'équipe Jobely seulement', async () => {
      const payroll = await t.addMember(owner, 'payroll_manager');
      const other = await t.registerCompany();
      await enable(payroll);
      await asOwner("insert into platform.membership (company_id, user_id, status, activated_at) values ($1, $2, 'active', now())", [other.ctx.companyId, payroll.ctx.userId]);
      await enable(owner);
      expect(answer(await reset(payroll.employeeId))).toEqual([409, 'mfa_reset_by_support']);
      const self = (await t.get('/me', owner)).body.employee.id;
      expect(answer(await reset(self))).toEqual([409, 'mfa_reset_by_support']);
      expect((await t.get('/me', payroll)).body.mfa.enabled).toBe(true);
    });
  });

  describe('appareils et connexions', () => {
    it('liste ses appareils ; en déconnecter un agit tout de suite, renouvellement compris', async () => {
      const phone = await signIn(owner, 'Pixel 9');
      const { body } = await t.get('/me/devices', owner);
      expect(body.devices).toHaveLength(2);
      expect(body.devices[0]).toMatchObject({ current: true, company: 'Atelier' });
      expect(body.devices[1]).toMatchObject({ current: false, label: 'Pixel 9' });
      expect((await t.del(`/me/devices/${body.devices[1].id}`, owner)).status).toBe(204);
      expect(answer(await t.get('/me', phone))).toEqual([401, 'session_revoked']);
      expect((await t.http.post('/auth/refresh').send({ refreshToken: phone.refreshToken })).status).toBe(401);
      expect((await t.get('/me/devices', owner)).body.devices).toHaveLength(1);
      expect(answer(await t.del(`/me/devices/${body.devices[0].id}`, owner))).toEqual([409, 'current_device']);
    });

    it('un appareil renouvelé reste le même ; « tous les autres » garde le sien', async () => {
      const phone = await signIn(owner);
      const renewed = await t.http.post('/auth/refresh').send({ refreshToken: phone.refreshToken });
      const s = t.session(renewed.body.accessToken);
      expect((await t.get('/me/devices', owner)).body.devices).toHaveLength(2);
      expect((await t.del('/me/devices', owner)).status).toBe(204);
      expect((await t.get('/me', s)).status).toBe(401);
      expect((await t.get('/me', owner)).status).toBe(200);
    });

    it('ne montre ni ne ferme les appareils d\'un autre, même collègue', async () => {
      const colleague = await t.addMember(owner, 'employee');
      const { body } = await t.get('/me/devices', colleague);
      expect(body.devices).toHaveLength(1);
      expect(answer(await t.del(`/me/devices/${body.devices[0].id}`, owner))).toEqual([404, 'not_found']);
      expect((await t.get('/me', colleague)).status).toBe(200);
      expect((await t.http.get('/me/devices')).status).toBe(401);
    });

    it('chaque nouvelle connexion alerte, sauf la toute première ; les échecs sont dans l\'historique', async () => {
      expect(await kinds(owner)).toEqual([]);
      const email = await emailOf(owner);
      await t.http.post('/auth/login').send({ email, password: 'Mauvais-mot-de-passe-1' });
      await signIn(owner, 'iPhone de test');
      await signIn(owner);
      expect(await kinds(owner)).toEqual(['security.new_login', 'security.new_login']);
      const { logins } = (await t.get('/me/devices', owner)).body;
      expect(logins.map((l: { kind: string }) => l.kind)).toEqual(['login', 'login', 'password_failed', 'login']);
      expect(logins[1].label).toBe('iPhone de test');
      expect(logins[0].ip).toMatch(/127\.0\.0\.1$/);
      expect(pushText(['security.new_login'], 'fr').body).not.toContain('@');
    });

    it('connexions et sessions terminées effacées après 12 mois, pas avant', async () => {
      await signIn(owner);
      const events = () => asOwner<{ n: number }>('select count(*)::int as n from platform.login_event where user_id = $1', [owner.ctx.userId]).then(([r]) => r.n);
      await asOwner("update platform.login_event set occurred_at = now() - interval '11 months' where user_id = $1", [owner.ctx.userId]);
      await t.app.get(NotificationPurgeService).run();
      expect(await events()).toBe(2);
      await asOwner("update platform.login_event set occurred_at = now() - interval '13 months' where user_id = $1", [owner.ctx.userId]);
      await t.app.get(NotificationPurgeService).run();
      expect(await events()).toBe(0);
      expect((await t.get('/me', owner)).status).toBe(200);
    });
  });

  describe('journal d\'audit', () => {
    const journal = (s = owner, q = '') => t.get(`/audit${q}`, s);

    it('qui a fait quoi, du plus récent au plus ancien, par pages et par rubrique, sans détail', async () => {
      const employee = await t.addMember(owner, 'employee');
      await t.put(`/roles/employees/${employee.employeeId}`, owner, { roles: ['hr_manager'] });
      await t.patch(`/employees/${employee.employeeId}`, owner, { jobTitle: 'Comptable' });
      const all = (await journal()).body.items;
      const role = all.find((e: { action: string }) => e.action === 'roles.changed');
      expect(role).toMatchObject({ category: 'roles', outcome: 'success', actor: { firstName: 'Amina', lastName: 'Koffi' }, about: { id: employee.employeeId, firstName: 'Kossi' } });
      expect(Object.keys(role).sort()).toEqual(['about', 'action', 'actor', 'at', 'category', 'id', 'outcome']);
      expect((await journal(owner, '?category=roles')).body.items.map((e: { action: string }) => e.action)).toEqual(['roles.changed']);

      const paged: { id: string }[] = [];
      let cursor: string | null = '';
      while (cursor !== null) {
        const { body }: { body: { items: { id: string }[]; nextCursor: string | null } } = await journal(owner, `?limit=1${cursor ? `&cursor=${cursor}` : ''}`);
        paged.push(...body.items);
        cursor = body.nextCursor;
      }
      expect(paged.map((e) => e.id)).toEqual(all.map((e: { id: string }) => e.id));
    });

    it('refusé sans le droit ; rien d\'une autre entreprise ; sa propre paie n\'y figure pas', async () => {
      const employee = await t.addMember(owner, 'employee');
      const hr = await t.addMember(owner, 'hr_manager');
      expect((await journal(employee)).status).toBe(403);
      expect((await journal(hr)).status).toBe(403);
      const stranger = await t.registerCompany();
      const mine = (await journal()).body.items.map((e: { id: string }) => e.id);
      const theirs = (await journal(stranger)).body.items.map((e: { id: string }) => e.id);
      expect(theirs.filter((id: string) => mine.includes(id))).toEqual([]);
      await asOwner("insert into audit.audit_log (company_id, action) values ($1, 'payroll.own.view')", [owner.ctx.companyId]);
      expect((await journal()).body.items.map((e: { action: string }) => e.action)).not.toContain('payroll.own.view');
      for (const q of ['?category=x', '?cursor=1%20or%201=1', '?limit=0', '?limit=500']) expect((await journal(owner, q)).status).toBe(400);
    });
  });

  it('la base refuse à l\'API d\'écrire une règle ou une connexion, et de réinitialiser hors des fonctions prévues', async () => {
    const employee = await t.addMember(owner, 'employee');
    const run = (s: Session, q: ReturnType<typeof sql>) => t.db.withContext(s.ctx, (trx) => q.execute(trx));
    for (const q of [
      sql`insert into platform.security_policy (company_id, mfa_required) values (${owner.ctx.companyId}, 'all')`,
      sql`delete from platform.login_event`, sql`insert into platform.login_event (user_id, kind) values (${owner.ctx.userId}, 'login')`,
      sql`select platform.clear_mfa(${owner.ctx.userId}, null)`, sql`select * from platform.admin_reset_mfa('x@demo.test')`,
    ]) await expect(run(owner, q)).rejects.toThrow(/permission denied/);
    for (const q of [sql`select platform.set_mfa_policy('all')`, sql`select * from platform.mfa_members()`, sql`select * from platform.reset_employee_mfa(${employee.employeeId})`]) {
      await expect(run(employee, q)).rejects.toThrow(/Réservé au propriétaire/);
    }
  });
});
