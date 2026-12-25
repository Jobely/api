import { createVerify, generateKeyPairSync, randomUUID } from 'crypto';
import { createServer, Server } from 'http';
import type { AddressInfo } from 'net';
import { loadEnv } from '../src/config/env';
import { PushService } from '../src/notifications/push.service';
import { NotificationPurgeService } from '../src/notifications/notification-purge.service';
import { asOwner, createTestApp, PASSWORD, Session, TestApp } from './helpers';

type Member = Session & { employeeId: string };
interface Sent { fid: string; notification: { title: string; body: string }; data: Record<string, string>; android: { notification: { tag: string } } }

const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const account = {
  type: 'service_account', project_id: 'jobely-test', client_email: 'push@jobely-test.iam.gserviceaccount.com',
  private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
};
const encoded = (v: object) => Buffer.from(JSON.stringify(v)).toString('base64');

/** Faux Google : vérifie la signature du compte de service, puis reçoit les envois. Aucun appel réel. */
class FakeFirebase {
  readonly sent: Sent[] = [];
  tokens = 0;
  /** Réponse d'erreur par téléphone. */
  readonly errors = new Map<string, { status: number; code?: string }>();
  url = '';
  private server!: Server;

  async start() {
    this.server = createServer(async (req, res) => {
      let raw = '';
      for await (const c of req) raw += c;
      const reply = (status: number, body: object) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
      if (req.url === '/token') {
        const [h, p, s] = new URLSearchParams(raw).get('assertion')!.split('.');
        const claims = JSON.parse(Buffer.from(p, 'base64url').toString());
        const valid = createVerify('RSA-SHA256').update(`${h}.${p}`).verify(publicKey, s, 'base64url')
          && claims.iss === account.client_email && claims.aud === 'https://oauth2.googleapis.com/token' && claims.exp - claims.iat <= 3600
          && claims.scope === 'https://www.googleapis.com/auth/firebase.messaging';
        this.tokens++;
        return valid ? reply(200, { access_token: `jeton-${this.tokens}`, expires_in: 3600 }) : reply(400, { error: 'invalid_grant' });
      }
      if (req.url !== '/v1/projects/jobely-test/messages:send' || req.headers.authorization !== `Bearer jeton-${this.tokens}`) return reply(401, { error: { status: 'UNAUTHENTICATED' } });
      const { message } = JSON.parse(raw) as { message: Sent };
      const e = this.errors.get(message.fid);
      if (e) return reply(e.status, { error: { status: 'X', details: e.code ? [{ '@type': 'type.googleapis.com/google.firebase.fcm.v1.FcmError', errorCode: e.code }] : [] } });
      this.sent.push(message);
      reply(200, { name: 'projects/jobely-test/messages/1' });
    });
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }
  stop() { return new Promise((r) => this.server.close(r)); }
}

const hour = new Date().getUTCHours();
/** Fuseau où il est actuellement cette heure-là. */
const zoneAt = (local: number) => { const o = local - hour; return o === 0 ? 'Etc/GMT' : `Etc/GMT${o > 0 ? '-' : '+'}${Math.abs(o)}`; };
const DAY_ZONE = zoneAt(12);
const NIGHT_ZONE = zoneAt(22 - hour <= 14 ? 22 : 2);
const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);

describe('Notifications, lot 2 : sur le téléphone (e2e)', () => {
  const google = new FakeFirebase();
  const saved = { ...process.env };
  let t: TestApp;
  let owner: Session;
  let kossi: Member;
  beforeAll(async () => {
    await google.start();
    Object.assign(process.env, { FIREBASE_SERVICE_ACCOUNT: encoded(account), FIREBASE_API_URL: google.url });
    t = await createTestApp();
  });
  beforeEach(async () => {
    owner = await t.registerCompany();
    await zone(DAY_ZONE);
    kossi = await t.addMember(owner, 'employee');
    google.sent.length = 0;
    google.errors.clear();
  });
  afterAll(async () => { await t.app.close(); await google.stop(); process.env = saved; });

  const zone = (z: string) => asOwner('update platform.company set default_timezone = $2 where id = $1', [owner.ctx.companyId, z]);
  const put = (path: string, s: Session, body: object) => t.http.put(path).set('Authorization', `Bearer ${s.token}`).send(body);
  const fid = () => `fid_${randomUUID()}`;
  const device = async (s: Session, id = fid(), locale = 'fr') => {
    const r = await put('/notifications/device', s, { installationId: id, platform: 'android', locale });
    expect([r.status, r.body]).toEqual([200, { enabled: true }]);
    return id;
  };
  const run = () => t.app.get(PushService).run();
  const to = (id: string) => google.sent.filter((m) => m.fid === id);
  /** Une réservation d'une minute sépare deux essais : on avance l'horloge. */
  const later = () => asOwner("update platform.push_delivery set next_at = now() - interval '1 second'");
  const disputed = async (start = '08:00', end = '12:00') => { // Kossi déclare, le propriétaire conteste
    const e = (await t.post('/time-entries', kossi, { date: yesterday, start, end, breakMinutes: 0 })).body;
    expect((await t.post(`/time-entries/${e.id}/contest`, owner, { version: e.version, reason: 'MOTIF-SECRET' })).status).toBe(200);
    return e as { id: string };
  };
  const pending = async (id: string) => (await asOwner('select 1 from platform.push_delivery join platform.push_device using (family) where installation_id = $1', [id])).length;

  it('texte général, sans nom, motif ni date ; une seule fois', async () => {
    const id = await device(kossi);
    await disputed();
    expect(await run()).toEqual({ sent: 1, failed: 0 });
    const [n] = (await t.get('/notifications', kossi)).body.items;
    expect(to(id)).toMatchObject([{ notification: { title: 'Jobely', body: 'Vos heures sont à revoir.' }, data: { notificationId: n.id }, android: { notification: { tag: n.id } } }]);
    expect(Object.keys(to(id)[0].data)).toEqual(['notificationId']);
    expect(JSON.stringify(google.sent)).not.toMatch(/SECRET|Kossi|Mensah|Atelier/);
    await later();
    expect(await run()).toEqual({ sent: 0, failed: 0 });
  });

  it('notification regroupée : le téléphone sonne une fois, jusqu\'à sa lecture', async () => {
    const id = await device(owner, fid(), 'en');
    const declare = (start: string, end: string) => t.post('/time-entries', kossi, { date: yesterday, start, end, breakMinutes: 0 });
    await declare('06:00', '07:00');
    await run();
    await declare('08:00', '09:00');
    await run();
    expect(to(id).map((m) => m.notification.body)).toEqual(['Hours are waiting for your approval.']);
    const [n] = (await t.get('/notifications', owner)).body.items;
    await t.post('/notifications/read-all', owner, { lastId: n.id });
    await declare('10:00', '11:00');
    await run();
    expect(to(id)).toHaveLength(2);
  });

  it('la nuit rien ne part ; le matin, un seul envoi pour tout', async () => {
    const id = await device(kossi);
    await zone(NIGHT_ZONE);
    await disputed();
    await put(`/roles/employees/${kossi.employeeId}`, owner, { roles: ['hr_manager'] });
    expect(await run()).toEqual({ sent: 0, failed: 0 });
    await zone(DAY_ZONE);
    expect(await run()).toEqual({ sent: 1, failed: 0 });
    expect(to(id)[0]).toMatchObject({ notification: { body: 'Vous avez 2 nouvelles notifications.' } });
    expect(to(id)[0].data).toEqual({}); // la liste s'ouvrira
    expect(await pending(id)).toBe(0);
  });

  it('lue entre-temps dans l\'application : plus d\'envoi', async () => {
    const id = await device(kossi);
    await disputed();
    const [n] = (await t.get('/notifications', kossi)).body.items;
    await t.post(`/notifications/${n.id}/read`, kossi);
    await run();
    expect(to(id)).toEqual([]);
  });

  describe('fin de connexion', () => {
    const login = async () => {
      const [{ email }] = await asOwner<{ email: string }>('select u.email from platform.user_account u where id = $1', [kossi.ctx.userId]);
      return (await t.http.post('/auth/login').send({ email, password: PASSWORD })).body as { accessToken: string; refreshToken: string };
    };

    it('le renouvellement du jeton garde le téléphone ; la déconnexion l\'arrête', async () => {
      const first = await login();
      const id = await device(t.session(first.accessToken));
      const next = (await t.http.post('/auth/refresh').send({ refreshToken: first.refreshToken })).body;
      const e = await disputed();
      await run();
      expect(to(id)).toHaveLength(1);

      expect((await t.post('/auth/logout', t.session(next.accessToken))).status).toBeLessThan(300);
      await t.post(`/time-entries/${e.id}/maintain`, kossi, { version: 1, reason: 'Exact' });
      await put(`/roles/employees/${kossi.employeeId}`, owner, { roles: ['hr_manager'] });
      await run();
      expect(to(id)).toHaveLength(1);
      await t.app.get(NotificationPurgeService).run();
      expect(await asOwner('select 1 from platform.push_device where installation_id = $1', [id])).toEqual([]);
    });

    it('deux téléphones reçoivent ; un téléphone partagé ne sert qu\'au dernier connecté', async () => {
      const a = await device(kossi);
      const b = await device(t.session((await login()).accessToken));
      await disputed();
      await run();
      expect([to(a).length, to(b).length]).toEqual([1, 1]);

      await device(owner, b); // le propriétaire se connecte sur le téléphone de Kossi
      await put(`/roles/employees/${kossi.employeeId}`, owner, { roles: ['hr_manager'] });
      await run();
      expect([to(a).length, to(b).length]).toEqual([2, 1]);
    });
  });

  it('entreprise bloquée ou personne partie : rien', async () => {
    const id = await device(kossi);
    await disputed();
    await t.setSubscription(owner, 'suspended');
    await run();
    expect(to(id)).toEqual([]);
    await t.setSubscription(owner, 'trialing', new Date(Date.now() + 86_400_000));
    await asOwner("update platform.membership set status = 'suspended' where id = $1", [kossi.ctx.membershipId]);
    await run();
    expect(to(id)).toEqual([]);
  });

  it('panne de Firebase : nouvel essai plus tard, puis abandon après un jour', async () => {
    const id = await device(kossi);
    await disputed();
    google.errors.set(id, { status: 503, code: 'UNAVAILABLE' });
    expect(await run()).toEqual({ sent: 0, failed: 1 });
    expect(await run()).toEqual({ sent: 0, failed: 0 }); // pas avant une minute
    google.errors.set(id, { status: 404 }); // 404 sans le code attendu : le téléphone est gardé
    await later();
    expect(await run()).toEqual({ sent: 0, failed: 1 });
    google.errors.clear();
    await later();
    expect(await run()).toEqual({ sent: 1, failed: 0 });

    await put(`/roles/employees/${kossi.employeeId}`, owner, { roles: ['hr_manager'] });
    await asOwner("update platform.push_delivery set created_at = now() - interval '25 hours'");
    expect(await run()).toEqual({ sent: 0, failed: 0 });
    expect(await pending(id)).toBe(0);
  });

  it('application désinstallée : le téléphone est oublié', async () => {
    const id = await device(kossi);
    await disputed();
    google.errors.set(id, { status: 404, code: 'UNREGISTERED' });
    expect(await run()).toEqual({ sent: 0, failed: 0 });
    expect(await asOwner('select 1 from platform.push_device where installation_id = $1', [id])).toEqual([]);
  });

  it('deux instances en même temps : aucun doublon, un seul jeton Google', async () => {
    const before = google.tokens;
    const ids = await Promise.all([device(await t.addMember(owner, 'hr_manager')), device(await t.addMember(owner, 'hr_manager')), device(owner)]);
    await t.post('/time-entries', kossi, { date: yesterday, start: '08:00', end: '12:00', breakMinutes: 0 });
    await Promise.all([run(), run(), run()]);
    for (const id of ids) expect(to(id)).toHaveLength(1);
    expect(google.tokens - before).toBeLessThanOrEqual(1);
  });

  it('saisies refusées, tables illisibles par l\'API', async () => {
    const send = (body: object) => put('/notifications/device', kossi, { installationId: fid(), platform: 'android', locale: 'fr', ...body });
    for (const bad of [{ installationId: "x'; drop table--" }, { installationId: 'court' }, { platform: 'web' }, { locale: 'de' }, { userId: owner.ctx.userId }]) {
      expect((await send(bad)).status).toBe(400);
    }
    expect((await t.http.put('/notifications/device').send({})).status).toBe(401);
    for (const table of ['push_device', 'push_delivery']) {
      await expect(t.db.withContext(owner.ctx, (trx) => trx.executeQuery({ sql: `select * from platform.${table}`, parameters: [], query: { kind: 'RawNode' }, queryId: { queryId: '1' } } as never))).rejects.toMatchObject({ code: '42501' });
    }
  });

  it('configuration : clé illisible refusée sans être montrée ; sans clé, rien n\'est promis', async () => {
    const env = (v: string | undefined) => {
      const old = process.env.FIREBASE_SERVICE_ACCOUNT;
      if (v === undefined) delete process.env.FIREBASE_SERVICE_ACCOUNT; else process.env.FIREBASE_SERVICE_ACCOUNT = v;
      try { return loadEnv().firebase; } finally { process.env.FIREBASE_SERVICE_ACCOUNT = old; }
    };
    expect(env(undefined)).toBeUndefined();
    expect(() => env('SECRET')).toThrow(/^FIREBASE_SERVICE_ACCOUNT illisible/);
    expect(() => env(encoded({ ...account, private_key: 'SECRET' }))).toThrow(/^(?!.*SECRET).*illisible/);
    expect(() => env(encoded({ ...account, project_id: '../autre' }))).toThrow('n\'est pas une clé');
    expect(env(encoded(account))).toMatchObject({ projectId: 'jobely-test' });
  });

  describe('choix de chacun', () => {
    const ALL = { hours: true, leave: true, pay: true, team: true, reminder: true };
    const prefer = (s: Session, body: object) => put('/notifications/preferences', s, body);

    it('une catégorie coupée ne sonne plus, mais reste dans l\'application', async () => {
      const id = await device(kossi);
      expect((await t.get('/notifications/preferences', kossi)).body).toEqual(ALL);
      const r = await prefer(kossi, { ...ALL, hours: false });
      expect([r.status, r.body]).toEqual([200, { ...ALL, hours: false }]);
      await disputed();
      expect(await run()).toEqual({ sent: 0, failed: 0 });
      expect((await t.get('/notifications', kossi)).body).toMatchObject({ unread: 1, items: [{ kind: 'hours.disputed' }] });
      expect((await t.get('/notifications/preferences', owner)).body).toEqual(ALL); // celles des autres ne changent pas

      expect((await put(`/roles/employees/${kossi.employeeId}`, owner, { roles: ['hr_manager'] })).status).toBe(200);
      expect(await run()).toEqual({ sent: 1, failed: 0 }); // les autres catégories sonnent
      expect(to(id)).toHaveLength(1);
      await prefer(kossi, ALL);
      await disputed('13:00', '17:00');
      expect(await run()).toEqual({ sent: 1, failed: 0 });
    });

    it('couper annule aussi ce qui attendait', async () => {
      const id = await device(kossi);
      await disputed();
      expect(await pending(id)).toBe(1);
      await prefer(kossi, { ...ALL, hours: false });
      expect(await pending(id)).toBe(0);
    });

    it.each([{}, { ...ALL, hours: null }, { ...ALL, hours: 'false' }, { ...ALL, autre: true }])('choix refusé : %j', async (bad) => {
      expect((await prefer(kossi, bad)).status).toBe(400);
    });

    it('un rappel sonne avec un texte général', async () => {
      const id = await device(kossi, fid(), 'en');
      await asOwner("insert into platform.notification (company_id, membership_id, kind) values ($1, $2, 'reminder.hours_missing')", [kossi.ctx.companyId, kossi.ctx.membershipId]);
      await run();
      expect(to(id)).toMatchObject([{ notification: { title: 'Jobely', body: 'Remember to log your hours.' } }]);
    });
  });
});
