process.env.ADMIN_ENCRYPTION_KEY ??= Buffer.alloc(32, 7).toString('base64');
import { createTestApp, Session, TestApp, uniq } from './helpers';
import { spawn } from 'child_process';
import { sql } from 'kysely';
import { Client } from 'pg';
import { currentStep, matchTotp, totpCode } from '../src/common/totp';
import { fromMinor, toMinor } from '../src/common/money';
import { open, seal } from '../src/common/secret-box';
import { loadEnv } from '../src/config/env';

const OWNER_URL = process.env.MIGRATION_DATABASE_URL ?? 'postgresql://postgres:postgres@127.0.0.1:5432/jobly_e2e';
const ADMIN_PASSWORD = 'Admin-Motdepasse-Solide-2026';

const fromBase32 = (s: string) => {
  const bits = [...s].map((c) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c).toString(2).padStart(5, '0')).join('');
  return Buffer.from((bits.match(/.{8}/g) ?? []).map((b) => parseInt(b, 2)));
};

/** Exécute la vraie commande, en répondant à ses questions comme un humain. */
function createAdmin(args: string[], opts: { password?: string; confirm?: string; badCode?: boolean; env?: object } = {}) {
  return new Promise<{ code: number | null; output: string; secret?: Buffer }>((resolve) => {
    const child = spawn('node', ['scripts/create-admin.js', ...args], { env: { ...process.env, MIGRATION_DATABASE_URL: OWNER_URL, ...opts.env } });
    const password = opts.password ?? ADMIN_PASSWORD;
    let output = '';
    let secret: Buffer | undefined;
    const answered = new Set<string>();
    const reply = (prompt: string, answer: () => string) => {
      if (output.includes(prompt) && !answered.has(prompt)) { answered.add(prompt); child.stdin.write(`${answer()}\n`); }
    };
    const read = (chunk: Buffer) => {
      output += chunk;
      const m = /Clé : ([A-Z2-7]{32})/.exec(output);
      if (m) secret = fromBase32(m[1]);
      reply('minimum) : ', () => password);
      reply('Confirmer le mot de passe : ', () => opts.confirm ?? password);
      reply('chiffres affiché : ', () => (opts.badCode ? '000000' : totpCode(secret!, currentStep() - 1)));
    };
    child.stdout.on('data', read);
    child.stderr.on('data', read);
    child.on('close', (code) => resolve({ code, output, secret }));
  });
}

describe('Espace admin', () => {
  let t: TestApp;
  let owner: Client; // propriétaire de la base : préparation et vérifications uniquement
  let email: string;
  let secret: Buffer;
  let token: string;

  const result = (r: { status: number; body: { code?: string } }) => [r.status, r.body.code];
  const login = (over: object = {}) => t.http.post('/admin/auth/login').send({ email, password: ADMIN_PASSWORD, code: totpCode(secret, currentStep()), ...over });
  const unlock = () => owner.query('update platform.admin_account set last_totp_step = 0, failed_login_count = 0, locked_until = null');
  const call = (method: 'get' | 'post' | 'patch' | 'put' | 'delete', path: string, body?: object, bearer = token) =>
    t.http[method](`/admin${path}`).set('Authorization', `Bearer ${bearer}`).send(body);
  const plan = async (code: string) => (await call('get', '/plans')).body.find((p: { code: string }) => p.code === code);
  const newPlan = async () => (await call('post', '/plans', { code: `p${uniq()}`, name: 'Formule test' })).body;
  const uemoa = async () => (await call('get', '/regions')).body.find((r: { code: string }) => r.code === 'uemoa');
  let initialSettings: object;

  beforeAll(async () => {
    t = await createTestApp();
    owner = new Client({ connectionString: OWNER_URL });
    await owner.connect();
    email = `admin${uniq()}@demo.test`;
    const r = await createAdmin([email]);
    expect(r.output).toContain('Administrateur créé.');
    secret = r.secret!;
    const s = await login();
    expect(s.status).toBe(200);
    token = s.body.accessToken;
    initialSettings = (await call('get', '/settings')).body;
  });
  beforeEach(unlock);
  afterAll(async () => {
    await call('patch', '/settings', initialSettings); // les autres suites partagent la base
    await owner.end();
    await t.app.close();
  });

  describe('outils', () => {
    it('TOTP conforme à la RFC 6238', () => {
      const key = Buffer.from('12345678901234567890');
      expect([59, 1111111109, 1234567890, 20000000000].map((s) => totpCode(key, Math.floor(s / 30)))).toEqual(['287082', '081804', '005924', '353130']);
      expect(matchTotp(key, '287082', 59_000)).toBe(1);
      expect(matchTotp(key, '287082', 59_000 + 60_000)).toBeNull();
      expect(matchTotp(key, '28708', 59_000)).toBeNull();
    });
    it('montants selon la devise', () => {
      expect([toMinor('5000', 0), toMinor('19.9', 2), toMinor('19.90', 2), toMinor('0', 0)]).toEqual([5000, 1990, 1990, 0]);
      expect([toMinor('5000.5', 0), toMinor('1.999', 2), toMinor('-1', 2), toMinor('1e3', 0)]).toEqual([null, null, null, null]);
      expect([fromMinor('5000', 0), fromMinor(1990, 2), fromMinor(5, 2)]).toEqual(['5000', '19.90', '0.05']);
    });
    it('un secret chiffré est lié à son propriétaire et à sa clé', () => {
      const key = Buffer.alloc(32, 1);
      const box = seal(key, secret, 'a');
      expect(open(key, box, 'a').equals(secret)).toBe(true);
      expect(() => open(key, box, 'b')).toThrow();
      expect(() => open(Buffer.alloc(32, 2), box, 'a')).toThrow();
    });
  });

  it('consommation de Jobe : des totaux par jour, sans conversation ni personne', async () => {
    const used = '2020-01-02';
    await owner.query('insert into platform.ai_daily_total (used_on, messages, input_tokens, output_tokens) values ($1, 3, 4200, 250) on conflict do nothing', [used]);
    const { rows } = await owner.query('select count(*)::integer as n from platform.ai_daily_total');
    const r = await call('get', '/assistant/usage');
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ dailyLimit: expect.any(Number) });
    if (rows[0].n <= 30) expect(r.body.days).toContainEqual({ day: used, messages: 3, inputTokens: 4200, outputTokens: 250 });
    expect((await t.http.get('/admin/assistant/usage')).status).toBe(401);
    await owner.query('delete from platform.ai_daily_total where used_on = $1', [used]);
  });

  describe('création par commande', () => {
    it('n\'enregistre rien si le code, la confirmation ou la longueur est incorrecte ; ne montre jamais le mot de passe', async () => {
      const e = `x${uniq()}@demo.test`;
      const rs = await Promise.all([
        createAdmin([e], { badCode: true }), createAdmin([e], { confirm: 'autre' }), createAdmin([e], { password: 'court' }),
        createAdmin([e], { env: { ADMIN_ENCRYPTION_KEY: 'abc' } }), createAdmin(['pas-un-email']), createAdmin([email]),
      ]);
      expect(rs.map((r) => r.code)).toEqual([1, 1, 1, 1, 1, 1]);
      expect(rs.map((r) => r.output).join()).not.toContain(ADMIN_PASSWORD);
      expect((await owner.query('select 1 from platform.admin_account where email = $1', [e])).rowCount).toBe(0);
    });
    it('--reset change les accès et coupe les sessions ; --disable bloque tout', async () => {
      const e = `r${uniq()}@demo.test`;
      const first = await createAdmin([e]);
      const s = await login({ email: e, code: totpCode(first.secret!, currentStep()) });
      expect((await call('get', '/plans', undefined, s.body.accessToken)).status).toBe(200);
      const second = await createAdmin([e, '--reset'], { password: 'Un-Autre-Motdepasse-2026' });
      expect(second.code).toBe(0);
      expect(result(await call('get', '/plans', undefined, s.body.accessToken))).toEqual([401, 'session_revoked']);
      const again = await login({ email: e, password: 'Un-Autre-Motdepasse-2026', code: totpCode(second.secret!, currentStep()) });
      expect(again.status).toBe(200);
      expect((await createAdmin([e, '--disable'])).code).toBe(0);
      expect((await call('get', '/plans', undefined, again.body.accessToken)).status).toBe(401);
      await unlock();
      expect(result(await login({ email: e, password: 'Un-Autre-Motdepasse-2026', code: totpCode(second.secret!, currentStep()) }))).toEqual([401, 'invalid_credentials']);
    });
  });

  describe('connexion', () => {
    it('même réponse pour un e-mail, un mot de passe ou un code faux', async () => {
      for (const over of [{ email: 'inconnu@demo.test' }, { password: 'faux' }, { code: '000000' }]) {
        expect(result(await login(over))).toEqual([401, 'invalid_credentials']);
      }
    });
    it('un code ne sert qu\'une fois, même en simultané', async () => {
      const code = totpCode(secret, currentStep());
      const rs = await Promise.all([login({ code }), login({ code }), login({ code })]);
      expect(rs.map((r) => r.status).sort()).toEqual([200, 401, 401]);
    });
    it('verrouille après 5 échecs, même avec les bons identifiants', async () => {
      for (let i = 0; i < 5; i++) await login({ password: 'faux' });
      expect(result(await login())).toEqual([429, 'rate_limited']);
    });
    it('un verrouillage posé pendant la vérification du mot de passe est respecté', async () => {
      const lock = new Client({ connectionString: OWNER_URL });
      await lock.connect();
      await lock.query('begin');
      await lock.query("update platform.admin_account set locked_until = now() + interval '15 minutes' where email = $1", [email]);
      const pending = login().then((r) => r); // lit l'état non verrouillé, puis attend la ligne
      for (let i = 0; i < 100; i++) {
        if ((await owner.query("select 1 from pg_stat_activity where wait_event_type = 'Lock' and query like '%last_totp_step%'")).rowCount) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      await lock.query('commit');
      await lock.end();
      expect((await pending).status).toBe(401);
    });
    it('déconnexion immédiate ; jeton stocké haché', async () => {
      const s = (await login()).body.accessToken as string;
      const rows = await owner.query("select encode(token_hash, 'escape') h from platform.admin_session");
      expect(JSON.stringify(rows.rows)).not.toContain(s);
      expect((await call('post', '/auth/logout', undefined, s)).status).toBe(204);
      expect(result(await call('get', '/plans', undefined, s))).toEqual([401, 'session_revoked']);
    });
    it('session refusée une fois expirée, ou si le compte est désactivé', async () => {
      const s = (await login()).body.accessToken as string;
      const open = async () => (await call('get', '/plans', undefined, s)).status;
      expect(await open()).toBe(200);
      await owner.query("update platform.admin_account set status = 'disabled' where email = $1", [email]);
      expect(await open()).toBe(401);
      await owner.query("update platform.admin_account set status = 'active' where email = $1", [email]);
      expect(await open()).toBe(200);
      await owner.query("update platform.admin_session set expires_at = now() where token_hash = sha256($1::bytea)", [Buffer.from(s)]);
      expect(await open()).toBe(401);
    });
    it('espace désactivé sans clé de chiffrement', async () => {
      const key = process.env.ADMIN_ENCRYPTION_KEY;
      delete process.env.ADMIN_ENCRYPTION_KEY;
      const off = await createTestApp();
      process.env.ADMIN_ENCRYPTION_KEY = key;
      expect(result(await off.http.post('/admin/auth/login').send({ email, password: 'x', code: '123456' }))).toEqual([503, 'admin_not_configured']);
      expect((await off.http.get('/admin/plans').set('Authorization', `Bearer ${token}`)).status).toBe(503);
      await off.app.close();
      expect(loadEnv().adminEncryptionKey).toHaveLength(32);
    });
  });

  describe('étanchéité', () => {
    let company: Session;
    beforeAll(async () => { company = await t.registerCompany(); });

    it.each([
      ['get', '/plans'], ['get', '/entitlements'], ['get', '/currencies'], ['get', '/regions'], ['get', '/settings'], ['post', '/plans'],
      ['post', '/regions'], ['patch', '/settings'], ['post', '/auth/logout'],
    ] as const)('%s /admin%s refuse l\'absence de jeton et le jeton d\'un client', async (method, path) => {
      expect((await t.http[method](`/admin${path}`)).status).toBe(401);
      expect((await call(method, path, {}, company.token)).status).toBe(401);
    });
    it('un jeton admin n\'ouvre aucune route client', async () => {
      expect((await t.http.get('/me').set('Authorization', `Bearer ${token}`)).status).toBe(401);
      expect((await t.http.get('/employees').set('Authorization', `Bearer ${token}`)).status).toBe(401);
    });
    const denied = (q: Promise<unknown>) => expect(q).rejects.toMatchObject({ code: '42501' });
    it('la base interdit au code client les tables admin et le catalogue', async () => {
      await denied(t.db.withContext(company.ctx, (trx) => sql`select 1 from platform.admin_account`.execute(trx)));
      await denied(t.db.withContext(company.ctx, (trx) => sql`select 1 from platform.admin_session`.execute(trx)));
      await denied(t.db.withContext(company.ctx, (trx) => sql`update billing.settings set trial_days = 365`.execute(trx)));
      await denied(t.db.withContext(company.ctx, (trx) => sql`update billing.price_region set name = 'x'`.execute(trx)));
      await denied(t.db.withContext(company.ctx, (trx) => sql`update billing.plan_price set amount_minor = 0`.execute(trx)));
    });
    it('la base interdit au rôle admin les données RH, la création d\'admins et le changement de mot de passe', async () => {
      await denied(t.db.withAdmin((trx) => sql`select 1 from hr.employee`.execute(trx)));
      await denied(t.db.withAdmin((trx) => sql`select 1 from platform.user_account`.execute(trx)));
      await denied(t.db.withAdmin((trx) => sql`insert into platform.admin_account (email, password_hash, totp_secret_enc) values ('a@b.c', 'x', 'x')`.execute(trx)));
      await denied(t.db.withAdmin((trx) => sql`update platform.admin_account set password_hash = 'x'`.execute(trx)));
      const seen = await t.db.withAdmin((trx) => sql`select 1 from audit.audit_log where company_id is not null`.execute(trx));
      expect(seen.rows).toHaveLength(0);
    });
    it('le rôle admin ne survit pas à la transaction', async () => {
      await t.db.withAdmin(async () => undefined);
      const r = await sql<{ u: string }>`select current_user as u`.execute(t.db.kysely);
      expect(r.rows[0].u).toBe('jobly_api');
    });
  });

  describe('formules et limites', () => {
    it('crée, modifie, audite ; code unique', async () => {
      const code = `p${uniq()}`;
      const r = await call('post', '/plans', { code, name: 'Pro' });
      expect(r.status).toBe(201);
      expect(r.body).toMatchObject({ code, isPublic: false, isActive: true, prices: [], customizedEntitlements: [], entitlements: { max_employees: 3 } });
      expect(result(await call('post', '/plans', { code, name: 'Bis' }))).toEqual([409, 'code_taken']);
      expect((await call('patch', `/plans/${r.body.id}`, { name: 'Pro+', isPublic: true })).body).toMatchObject({ name: 'Pro+', isPublic: true });
      expect(result(await call('patch', `/plans/${r.body.id}`, {}))).toEqual([400, 'validation_error']);
      expect(result(await call('patch', `/plans/${r.body.id}`, { code: 'x' }))).toEqual([400, 'validation_error']);
      expect(result(await call('patch', '/plans/00000000-0000-4000-8000-000000000000', { name: 'x' }))).toEqual([404, 'not_found']);
      const audit = await owner.query('select action, actor_user_id, company_id from audit.audit_log where resource_id = $1 order by id', [r.body.id]);
      expect(audit.rows.map((a) => a.action)).toEqual(['admin.plan.created', 'admin.plan.updated']);
      expect(audit.rows[0].company_id).toBeNull();
      expect(audit.rows[0].actor_user_id).toBeTruthy();
    });
    it.each([
      ['max_employees', 25, 200], ['max_employees', null, 200], ['max_employees', -1, 400], ['max_employees', 1.5, 400], ['max_employees', '25', 400],
      ['module.payroll', true, 200], ['module.payroll', null, 400], ['module.payroll', 'true', 400], ['inconnu', 1, 404],
    ])('droit %s = %j → %i', async (key, value, status) => {
      const p = await newPlan();
      const r = await call('put', `/plans/${p.id}/entitlements/${key}`, { value });
      expect(r.status).toBe(status);
      if (status === 200) {
        expect(r.body.entitlements[key]).toBe(value);
        const back = await call('delete', `/plans/${p.id}/entitlements/${key}`);
        expect(back.body.customizedEntitlements).toEqual([]);
        expect((await call('delete', `/plans/${p.id}/entitlements/${key}`)).status).toBe(404);
      }
    });
    it('la formule d\'essai, sa durée et ses limites s\'appliquent aux entreprises sans changer le code', async () => {
      const p = await newPlan();
      await call('put', `/plans/${p.id}/entitlements/max_employees`, { value: 2 });
      expect((await call('patch', '/settings', { trialPlanId: p.id, trialDays: 30 })).status).toBe(200);
      expect(result(await call('patch', `/plans/${p.id}`, { isActive: false }))).toEqual([409, 'trial_plan_required']);

      const c = await t.registerCompany();
      const sub = await t.db.withContext(c.ctx, (trx) => sql<{ plan_id: string; days: number }>`
        select plan_id, round(extract(epoch from trial_ends_at - now()) / 86400)::int as days from billing.subscription`.execute(trx));
      expect(sub.rows[0]).toEqual({ plan_id: p.id, days: 30 });
      const add = () => t.post('/employees', c, { firstName: 'A', lastName: 'B' });
      expect((await add()).status).toBe(201);
      expect(result(await add())).toEqual([409, 'employee_limit_reached']);
      await call('put', `/plans/${p.id}/entitlements/max_employees`, { value: 3 });
      expect((await add()).status).toBe(201);
      await call('put', `/plans/${p.id}/entitlements/max_employees`, { value: 1 });
      expect((await t.get('/employees', c)).body.items).toHaveLength(3); // personne n'est supprimé
      expect(result(await add())).toEqual([409, 'employee_limit_reached']);

      await call('patch', '/settings', initialSettings);
      expect((await call('patch', `/plans/${p.id}`, { isActive: false })).body.isActive).toBe(false);
      expect(result(await call('patch', '/settings', { trialPlanId: p.id }))).toEqual([409, 'plan_inactive']);
    });
    it('réglages invalides', async () => {
      for (const body of [{}, { trialDays: 0 }, { graceDays: 61 }, { trialDays: null }, { defaultRegionId: '00000000-0000-4000-8000-000000000000' }, { trialPlanId: '00000000-0000-4000-8000-000000000000' }]) {
        expect(result(await call('patch', '/settings', body))).toEqual([400, 'validation_error']);
      }
    });
  });

  it('paiements à vérifier : visibles et clôturables par l\'admin seulement, action auditée', async () => {
    const c = await t.registerCompany();
    const planId = (await plan('starter')).id;
    const { invoice } = (await t.post('/subscription/change', c, { planId, interval: 'month' })).body;
    const { url } = (await t.post(`/subscription/invoices/${invoice.id}/pay`, c)).body;
    await t.post('/subscription/cancel', c); // sans effet pendant l'essai
    await t.post('/subscription/change', c, { planId: (await plan('business')).id, interval: 'month' }); // remplace la demande
    await t.http.post(`${new URL(url).pathname}/succeeded`);
    const mine = async () => (await call('get', '/payments/review')).body.find((p: { invoiceId: string }) => p.invoiceId === invoice.id);
    const row = await mine();
    expect(row).toMatchObject({ companyName: 'Atelier', reason: 'invoice_replaced', provider: 'test', amount: '9840', currency: 'XOF' });
    expect((await call('get', '/payments/review', undefined, c.token)).status).toBe(401);
    expect((await call('post', `/payments/review/${row.id}/close`)).status).toBe(204);
    expect(await mine()).toBeUndefined();
    expect((await call('post', `/payments/review/${row.id}/close`)).status).toBe(404);
    expect((await owner.query("select 1 from audit.audit_log where action = 'admin.payment.review_closed' and resource_id = $1", [row.id])).rowCount).toBe(1);
  });

  describe('régions et prix', () => {
    it('une formule a un prix et une devise par région', async () => {
      const p = await newPlan();
      const euro = await call('post', '/regions', { code: `euro${uniq()}`, name: 'Zone euro', currency: 'EUR' });
      expect(euro.status).toBe(201);
      const home = await uemoa();
      expect(home).toMatchObject({ currency: 'XOF', countries: ['BF', 'BJ', 'CI', 'GW', 'ML', 'NE', 'SN', 'TG'] });
      await call('put', `/plans/${p.id}/prices`, { regionId: home.id, interval: 'month', amount: '5000' });
      const r = await call('put', `/plans/${p.id}/prices`, { regionId: euro.body.id, interval: 'month', amount: '19.90' });
      expect(r.status).toBe(200);
      expect(r.body.prices).toEqual(expect.arrayContaining([
        expect.objectContaining({ region: 'uemoa', interval: 'month', currency: 'XOF', amount: '5000' }),
        expect.objectContaining({ region: euro.body.code, interval: 'month', currency: 'EUR', amount: '19.90' }),
      ]));
      expect(result(await call('put', `/plans/${p.id}/prices`, { regionId: home.id, interval: 'month', amount: '5000.50' }))).toEqual([400, 'validation_error']);
      expect(result(await call('put', `/plans/${p.id}/prices`, { regionId: home.id, interval: 'week', amount: '1' }))).toEqual([400, 'validation_error']);
    });
    it('changer un prix conserve l\'ancien ; deux changements simultanés laissent un seul prix actif', async () => {
      const p = await newPlan();
      const { id: regionId } = await uemoa();
      const set = (amount: string) => call('put', `/plans/${p.id}/prices`, { regionId, interval: 'year', amount });
      await set('50000');
      const rs = await Promise.all([set('60000'), set('70000')]);
      expect(rs.map((r) => r.status)).toEqual([200, 200]);
      const rows = await owner.query('select is_active, deactivated_at from billing.plan_price where plan_id = $1', [p.id]);
      expect(rows.rowCount).toBe(3);
      expect(rows.rows.filter((x) => x.is_active)).toHaveLength(1);
      expect(rows.rows.filter((x) => x.deactivated_at)).toHaveLength(2);
      const active = (await plan(p.code)).prices[0];
      expect((await call('delete', `/plans/${p.id}/prices/${active.id}`)).body.prices).toEqual([]);
      expect((await call('delete', `/plans/${p.id}/prices/${active.id}`)).status).toBe(404);
    });
    it('un pays n\'appartient qu\'à une région ; pays et devises vérifiés', async () => {
      const region = (over: object) => call('post', '/regions', { code: `r${uniq()}`, name: 'R', currency: 'EUR', ...over });
      expect(result(await region({ countries: ['TG'] }))).toEqual([409, 'country_in_other_region']);
      expect(result(await region({ countries: ['XX'] }))).toEqual([400, 'validation_error']);
      expect(result(await region({ currency: 'ZZZ' }))).toEqual([400, 'validation_error']);
      const r = await region({ countries: ['LU'] });
      const u = await call('patch', `/regions/${r.body.id}`, { countries: ['MT', 'LU'], isActive: false });
      expect(u.body).toMatchObject({ countries: ['LU', 'MT'], isActive: false });
      expect((await call('patch', `/regions/${r.body.id}`, { countries: [] })).body.countries).toEqual([]);
      expect(result(await call('patch', `/regions/${r.body.id}`, { currency: 'USD' }))).toEqual([400, 'validation_error']);
    });
  });

  it('réinitialise la double authentification d\'un compte client, motif gardé, entreprise informée', async () => {
    const s: Session = await t.registerCompany();
    const address = (await t.get('/me', s)).body.user.email as string;
    const reset = (over: object = {}, bearer = token) => call('post', '/accounts/mfa-reset', { email: address, reason: 'Identité vérifiée en appel vidéo', ...over }, bearer);
    expect(result(await reset())).toEqual([404, 'not_found']); // pas de protection active
    await t.post('/auth/confirm-password', s, { password: 'Motdepasse-Solide-2026' });
    const key = fromBase32((await t.post('/me/mfa/setup', s)).body.secret);
    await t.post('/me/mfa/confirm', s, { code: totpCode(key, currentStep()) });
    expect((await reset({}, s.token)).status).toBe(401);
    expect(result(await reset({ reason: 'ok' }))).toEqual([400, 'validation_error']);
    t.mailer.sent = [];
    expect((await reset()).status).toBe(204);
    expect((await t.get('/me', s)).status).toBe(401);
    expect(t.mailer.sent.map((m) => m.to.email)).toEqual([address]);
    const { rows } = await owner.query("select company_id, action, details from audit.audit_log where action like '%mfa_reset' and (company_id = $1 or resource_id = $2) order by id", [s.ctx.companyId, s.ctx.userId]);
    expect(rows).toEqual([
      { company_id: s.ctx.companyId, action: 'account.mfa_reset', details: { by: 'support' } },
      { company_id: null, action: 'admin.account.mfa_reset', details: { reason: 'Identité vérifiée en appel vidéo' } },
    ]);
  });
});
