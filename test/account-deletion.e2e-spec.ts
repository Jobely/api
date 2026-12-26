import { sql } from 'kysely';
import { CompanyPurgeService } from '../src/account-deletion/company-purge.service';
import { currentStep, totpCode } from '../src/common/totp';
import { AGREED, asOwner, createTestApp, PASSWORD, Session, TestApp, uniq } from './helpers';

const answer = (r: { status: number; body: { code?: string } }) => [r.status, r.body.code];
const month = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() - 1, 1)).toISOString().slice(0, 7);
type Member = Session & { employeeId: string };

describe('Suppression de compte', () => {
  let t: TestApp;
  let owner: Session;
  let staff: Member;
  let email: string;

  beforeAll(async () => { t = await createTestApp(); });
  afterAll(async () => { await t.app.close(); });
  beforeEach(async () => {
    owner = await t.registerCompany();
    staff = await t.addMember(owner, 'employee');
    email = await mailOf(staff);
    t.mailer.sent = [];
    t.mailer.fail = false;
  });

  const mailOf = async (s: Session) => (await t.get('/me', s)).body.user.email as string;
  const password = async (...sessions: Session[]) => { for (const s of sessions) expect((await t.post('/auth/confirm-password', s, { password: PASSWORD })).status).toBe(204); };
  const remove = async (s: Session) => { await password(s); return t.post('/me/deletion', s); };
  const byMail = (address: string, over: object = {}) => t.http.post('/auth/delete-account').send({ email: address, password: PASSWORD, ...over });
  const login = (address: string) => t.http.post('/auth/login').send({ email: address, password: PASSWORD });
  const card = async (id = staff.employeeId) => (await t.get(`/employees/${id}`, owner)).body;
  const count = async (query: string, ...params: unknown[]) => Number((await asOwner<{ n: string }>(`select count(*) as n from ${query}`, params))[0].n);
  const kinds = async (s: Session) => ((await t.get('/notifications', s)).body.items as { kind: string }[]).map((n) => n.kind);
  const today = new Date().toISOString().slice(0, 10);

  /** Toutes les tables d'une entreprise, avec leur nombre de lignes. */
  const footprint = async (companyId: string) => {
    const tables = await asOwner<{ name: string }>(`select t.oid::regclass::text as name from pg_class t join pg_attribute a on a.attrelid = t.oid and a.attname = 'company_id' and not a.attisdropped
      join pg_namespace n on n.oid = t.relnamespace where t.relkind = 'r' and n.nspname not like 'pg\\_%' order by 1`);
    const rows = await asOwner<{ name: string; n: number }>(tables.map((x) => `select '${x.name}' as name, count(*)::integer as n from ${x.name} where company_id = '${companyId}'`).join(' union all '));
    return Object.fromEntries(rows.filter((r) => r.n > 0).map((r) => [r.name, r.n]));
  };

  describe('un employé', () => {
    it('voit l\'effet, redonne son mot de passe, puis son compte disparaît aussitôt', async () => {
      expect((await t.get('/me/deletion', staff)).body).toEqual({ effect: 'account', days: 30, companies: [], plannedAt: null });
      expect(answer(await t.post('/me/deletion', staff))).toEqual([403, 'password_confirmation_required']);
      await t.put('/notifications/device', staff, { installationId: `inst-${uniq()}`, platform: 'android', locale: 'fr' });

      const r = await remove(staff);
      expect([r.status, r.body]).toEqual([200, { status: 'deleted' }]);
      expect(answer(await t.get('/me', staff))).toEqual([401, 'session_revoked']);
      expect(answer(await login(email))).toEqual([401, 'invalid_credentials']);

      const [user] = await asOwner<Record<string, unknown>>('select email::text, password_hash, status, last_login_at, email_verified_at from platform.user_account where id = $1', [staff.ctx.userId]);
      expect(user).toEqual({ email: `supprime-${staff.ctx.userId}@compte.invalid`, password_hash: null, status: 'deleted', last_login_at: null, email_verified_at: null });
      for (const table of ['device_session', 'login_event', 'mfa_factor', 'password_reset', 'email_verification']) expect([table, await count(`platform.${table} where user_id = $1`, staff.ctx.userId)]).toEqual([table, 0]);
      for (const table of ['notification', 'push_device', 'ai_conversation', 'ai_usage']) expect([table, await count(`platform.${table} where membership_id = $1`, staff.ctx.membershipId)]).toEqual([table, 0]);
      expect(t.mailer.sent.map((m) => [m.to.email, m.subject])).toEqual([[email, 'Votre compte Jobely est supprimé']]);
    });

    it('sa fiche et ses heures restent à l\'entreprise, qui est prévenue', async () => {
      const entry = await t.declareHours(staff, { date: today, start: '08:00', end: '12:00' });
      expect(entry.status).toBe(201);
      expect((await remove(staff)).status).toBe(200);
      expect(await card()).toMatchObject({ firstName: 'Kossi', status: 'active', hasAccount: false, workEmail: email });
      expect((await t.get(`/time-entries/${entry.body.id}`, owner)).status).toBe(200);
      expect(await kinds(owner)).toContain('team.account_deleted');
      const { items } = (await t.get('/audit', owner)).body;
      expect(items[0]).toMatchObject({ action: 'account.deleted', category: 'access', actor: { firstName: 'Kossi' } });
      // Aucune responsabilité ne se donne à une personne sans compte.
      expect(answer(await t.put(`/roles/employees/${staff.employeeId}`, owner, { roles: ['hr_manager'] }))).toEqual([409, 'member_without_account']);
    });

    it('un chef d\'équipe garde son nom dans l\'historique, mais plus aucun droit', async () => {
      const leader = await t.addLeader(owner, [staff.employeeId]);
      const entry = await t.declareHours(staff, { date: today, start: '08:00', end: '12:00' });
      expect((await t.post(`/time-entries/${entry.body.id}/confirm`, leader, { version: 1 })).status).toBe(200);
      expect((await remove(leader)).status).toBe(200);
      const seen = JSON.stringify((await t.get(`/time-entries/${entry.body.id}`, owner)).body);
      expect(seen).toContain('Kossi');
      expect(await count('iam.role_assignment where membership_id = $1 and revoked_at is null', leader.ctx.membershipId)).toBe(0);
    });

    it('réinvité, il retrouve sa fiche avec un compte neuf et le seul rôle d\'employé', async () => {
      await t.put(`/roles/employees/${staff.employeeId}`, owner, { roles: ['hr_manager'] });
      await t.declareHours(staff, { date: today, start: '08:00', end: '12:00' });
      await remove(staff);
      const invited = await t.post(`/employees/${staff.employeeId}/invitation`, owner, { delivery: 'link', email });
      expect(invited.status).toBe(201);
      expect((await card()).status).toBe('pending');
      const token = (invited.body.link as string).split('#token=')[1];
      expect((await t.http.post('/invitations/preview').send({ token })).body).toMatchObject({ accountExists: false, passwordPending: false });
      const accepted = await t.http.post('/invitations/accept').send({ token, password: PASSWORD, ...AGREED });
      expect(accepted.status).toBe(200);
      const back = t.session(accepted.body.accessToken);
      expect(back.ctx.membershipId).toBe(staff.ctx.membershipId);
      expect(back.ctx.userId).not.toBe(staff.ctx.userId);
      expect((await t.get(`/time-entries?from=${today}&to=${today}`, back)).body.items).toHaveLength(1);
      expect(answer(await t.get('/roles', back))).toEqual([403, 'permission_denied']);
      expect(await card()).toMatchObject({ status: 'active', hasAccount: true });
    });

    it('réinvité depuis la page web, il reçoit un mot de passe provisoire', async () => {
      await remove(staff);
      const { body } = await t.post(`/employees/${staff.employeeId}/invitation`, owner, { delivery: 'link', email });
      const r = await t.http.post('/invitations/confirm').send({ token: body.link.split('#token=')[1], ...AGREED });
      expect([r.status, r.body.email]).toEqual([200, email]);
      expect(r.body.temporaryPassword).toBeTruthy();
      expect((await t.http.post('/auth/login').send({ email, password: r.body.temporaryPassword })).body.status).toBe('authenticated');
    });

    it('l\'adresse redevient libre, et réintégrer la fiche ne rend aucun accès', async () => {
      await remove(staff);
      expect((await t.post(`/employees/${staff.employeeId}/archive`, owner, {})).status).toBe(200);
      const restored = await t.post(`/employees/${staff.employeeId}/restore`, owner);
      expect([restored.status, restored.body.hasAccount]).toEqual([200, false]);
      expect(await count('platform.membership where id = $1 and status = \'left\'', staff.ctx.membershipId)).toBe(1);
      const r = await t.http.post('/auth/register-company').send({ legalName: 'Neuve', displayName: 'Neuve', countryCode: 'TG', currency: 'XOF', timezone: 'Africa/Lome',
        ownerFirstName: 'Kossi', ownerLastName: 'Mensah', email, password: PASSWORD, ...AGREED });
      expect(r.status).toBe(201);
    });

    it('possible après la fin de l\'essai, et une panne d\'e-mail n\'y change rien', async () => {
      await t.setSubscription(owner, 'trialing', new Date(Date.now() - 86_400_000));
      expect(answer(await t.get('/time-entries', staff))).toEqual([402, 'subscription_restricted']);
      t.mailer.fail = true;
      expect((await remove(staff)).body).toEqual({ status: 'deleted' });
      expect(answer(await login(email))).toEqual([401, 'invalid_credentials']);
    });
  });

  describe('sans être connecté', () => {
    it('une personne partie de l\'entreprise ne se connecte plus, mais peut supprimer son compte', async () => {
      await t.post(`/employees/${staff.employeeId}/archive`, owner, {});
      expect((await login(email)).status).not.toBe(200);
      const before = (await kinds(owner)).length;
      expect((await byMail(email)).body).toEqual({ status: 'deleted' });
      expect((await kinds(owner)).length).toBe(before); // déjà partie : personne à prévenir
      expect(answer(await byMail(email))).toEqual([401, 'invalid_credentials']);
    });

    it('mot de passe faux refusé et compté, compte protégé : code exigé', async () => {
      expect(answer(await byMail(email, { password: 'faux' }))).toEqual([401, 'invalid_credentials']);
      expect(await count('platform.user_account where id = $1 and failed_login_count = 1', staff.ctx.userId)).toBe(1);
      expect(answer(await byMail(`inconnu${uniq()}@demo.test`))).toEqual([401, 'invalid_credentials']);

      await password(staff);
      const { secret } = (await t.post('/me/mfa/setup', staff)).body as { secret: string };
      const bits = [...secret].map((c) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c).toString(2).padStart(5, '0')).join('');
      const key = Buffer.from(bits.match(/.{8}/g)!.map((b) => parseInt(b, 2)));
      expect((await t.post('/me/mfa/confirm', staff, { code: totpCode(key, currentStep()) })).status).toBe(200);
      const missing = await byMail(email);
      expect(missing.status).not.toBe(200);
      expect(missing.body.code).toBe('mfa_code_required');
      await asOwner('update platform.mfa_factor set last_step = 0 where user_id = $1', [staff.ctx.userId]);
      expect((await byMail(email, { code: totpCode(key, currentStep()) })).body).toEqual({ status: 'deleted' });
      expect(await count('platform.mfa_recovery_code where user_id = $1', staff.ctx.userId)).toBe(0);
    });
  });

  describe('le seul propriétaire', () => {
    it('entreprise et compte partent dans 30 jours ; tout fonctionne d\'ici là et chacun est prévenu', async () => {
      const address = await mailOf(owner);
      expect((await t.get('/me/deletion', owner)).body).toEqual({ effect: 'company', days: 30, companies: [{ name: 'Atelier', people: 2, keepsInvoices: false }], plannedAt: null });
      const r = await remove(owner);
      expect(r.body).toMatchObject({ status: 'planned', companies: ['Atelier'] });
      const days = (Date.parse(r.body.plannedAt) - Date.now()) / 86_400_000;
      expect(Math.round(days * 100) / 100).toBe(30);

      expect((await t.get('/me', owner)).body.deletion).toEqual({ at: r.body.plannedAt, mine: true });
      expect((await t.get('/me', staff)).body.deletion).toEqual({ at: r.body.plannedAt, mine: false });
      expect(await kinds(staff)).toEqual(['company.deletion_planned']);
      expect((await login(address)).status).toBe(200);
      expect((await t.declareHours(staff, { date: today, start: '08:00', end: '12:00' })).status).toBe(201);
      expect(t.mailer.sent.map((m) => m.to.email)).toEqual([address]);
      expect(t.mailer.sent[0].text).toContain('Annuler la suppression');

      // Redemander ne repousse pas la date et n'écrit à personne.
      expect((await t.post('/me/deletion', owner)).body.plannedAt).toBe(r.body.plannedAt);
      expect(t.mailer.sent).toHaveLength(1);
      expect((await t.get('/me/deletion', owner)).body.plannedAt).toBe(r.body.plannedAt);
    });

    it('rien ne se paie plus ; lui seul annule, et tout reprend', async () => {
      await remove(owner);
      const plan = (await t.get('/subscription/plans', owner)).body.plans.find((p: { code: string }) => p.code === 'starter');
      expect(answer(await t.post('/subscription/change', owner, { planId: plan.id, interval: 'month' }))).toEqual([409, 'company_deletion_planned']);

      expect((await t.del('/me/deletion', staff)).status).toBe(204); // sans effet : il n'a rien demandé
      expect((await t.get('/me', owner)).body.deletion).not.toBeNull();
      expect((await t.del('/me/deletion', owner)).status).toBe(204);
      expect((await t.get('/me', staff)).body.deletion).toBeNull();
      expect(await kinds(staff)).toEqual(['company.deletion_cancelled']);
      const actions = ((await t.get('/audit', owner)).body.items as { action: string }[]).map((i) => i.action);
      expect(actions).toEqual(expect.arrayContaining(['company.deletion_planned', 'company.deletion_cancelled']));
      expect(await t.app.get(CompanyPurgeService).run()).toBeGreaterThanOrEqual(0);
      expect((await t.get('/me', owner)).status).toBe(200);
    });
  });

  describe('au jour dit', () => {
    const due = (s: Session) => asOwner('update platform.company set deletion_at = now() - interval \'1 minute\' where id = $1', [s.ctx.companyId]);
    const purge = () => t.app.get(CompanyPurgeService).run();

    /** Un peu de tout, par l'API : c'est ce que l'effacement doit traverser. */
    const live = async () => {
      const leader = await t.addLeader(owner, [staff.employeeId]);
      await t.put(`/roles/employees/${leader.employeeId}`, owner, { roles: ['hr_manager'] });
      const entry = await t.declareHours(staff, { date: today, start: '08:00', end: '12:00' });
      await t.post(`/time-entries/${entry.body.id}/confirm`, leader, { version: 1 });
      const types = (await t.get('/leave/types', owner)).body.items as { id: string }[];
      for (const type of types.slice(0, 2)) await t.post('/leave/requests', staff, { typeId: type.id, start: '2027-03-01', end: '2027-03-02' });
      await t.post('/me/data-requests', staff, { field: 'jobTitle', value: 'Menuisier' });
      await t.post(`/employees/${await t.addEmployee(owner)}/invitation`, owner, { delivery: 'link', email: `x${uniq()}@demo.test` });
      await password(owner);
      expect((await t.post(`/payroll/compensations/${staff.employeeId}`, owner, { type: 'monthly_salary', amount: '150000', effectiveFrom: `${month}-01` })).status).toBe(201);
      expect((await t.post('/payroll/contributions', owner, { name: 'Caisse', mode: 'percent', employee: '4.5', employer: '10', types: ['monthly_salary'], includeBonuses: false, excluded: [], from: month })).status).toBe(201);
      const seen = (await t.get(`/payroll/months/${month}`, owner)).body.items as { employee: { id: string }; version: string }[];
      const item = seen.find((i) => i.employee.id === staff.employeeId)!;
      expect((await t.post(`/payroll/months/${month}/validate`, owner, { items: [{ employeeId: staff.employeeId, version: item.version }] })).status).toBe(200);
      return leader;
    };

    it('tout disparaît, comptes de l\'équipe compris, sans toucher aux autres entreprises', async () => {
      const leader = await live();
      const other = await t.registerCompany();
      const neighbour = await t.addMember(other, 'employee');
      await t.declareHours(neighbour, { date: today, start: '08:00', end: '12:00' });
      // Cette personne travaille aussi chez le voisin : son compte lui sert encore.
      await asOwner('insert into platform.membership (company_id, user_id, status, activated_at) values ($1, $2, \'active\', now())', [other.ctx.companyId, leader.ctx.userId]);
      const [full, untouched] = [await footprint(owner.ctx.companyId), await footprint(other.ctx.companyId)];
      expect(Object.keys(full).length).toBeGreaterThan(28);

      const [address, leaderMail] = [await mailOf(owner), await mailOf(leader)];
      await remove(owner);
      expect(await purge()).toBe(0); // trop tôt
      await due(owner);
      t.mailer.sent = [];
      expect(await purge()).toBe(1);

      expect(await footprint(owner.ctx.companyId)).toEqual({});
      expect(await count('platform.company where id = $1', owner.ctx.companyId)).toBe(0);
      expect(await count('platform.user_account where id = any($1)', [owner.ctx.userId, staff.ctx.userId])).toBe(0);
      expect(await footprint(other.ctx.companyId)).toEqual(untouched);
      expect(answer(await t.get('/me', owner))).toEqual([401, 'session_revoked']);
      expect(answer(await login(address))).toEqual([401, 'invalid_credentials']);
      expect((await login(leaderMail)).body.company).toEqual({ id: other.ctx.companyId, displayName: 'Atelier' });
      expect(t.mailer.sent.map((m) => [m.to.email, m.subject])).toEqual([[address, 'Atelier est supprimée de Jobely']]);
      expect(t.mailer.sent[0].text).toContain('Jobely n\'a rien gardé.');
      expect(await purge()).toBe(0);
    });

    it('une entreprise qui a payé garde son nom et ses factures, et rien d\'autre', async () => {
      await live();
      await t.setSubscription(owner, 'active', null, new Date(Date.now() + 20 * 86_400_000));
      await asOwner('update billing.invoice set status = \'paid\', paid_at = now(), invoice_number = $2 where company_id = $1', [owner.ctx.companyId, `T-${uniq()}`]);
      expect((await t.get('/me/deletion', owner)).body.companies[0].keepsInvoices).toBe(true);
      await remove(owner);
      await due(owner);
      t.mailer.sent = [];
      expect(await purge()).toBe(1);
      const left = Object.keys(await footprint(owner.ctx.companyId));
      expect(left.length).toBeGreaterThan(1);
      expect(left.filter((n) => !n.startsWith('billing.'))).toEqual([]);
      expect(await asOwner('select status, legal_name from platform.company where id = $1', [owner.ctx.companyId])).toEqual([{ status: 'closed', legal_name: 'Atelier SARL' }]);
      expect(await count('platform.user_account where id = any($1)', [owner.ctx.userId, staff.ctx.userId])).toBe(0);
      expect(t.mailer.sent[0].text).toContain('ses factures payées');
      expect(await purge()).toBe(0);
    });
  });

  it('l\'API ne peut ni effacer une entreprise, ni lever l\'ajout seul, ni changer une preuve d\'accord', async () => {
    const denied = (query: ReturnType<typeof sql>) => expect(t.db.withContext(owner.ctx, (trx) => query.execute(trx))).rejects.toMatchObject({ code: '42501' });
    await denied(sql`select * from platform.purge_next_company()`);
    await denied(sql`select platform.erase_account(${staff.ctx.userId}::uuid, null, null)`);
    await denied(sql`select platform.erase_personal(${staff.ctx.userId}::uuid)`);
    await denied(sql`update platform.consent_record set version = 'x'`);
    await denied(sql`delete from platform.consent_record`);
    await t.db.withContext(owner.ctx, async (trx) => {
      await sql`select set_config('app.purging', 'on', true)`.execute(trx);
      expect((await sql<{ on: boolean }>`select app.purging() as on`.execute(trx)).rows[0].on).toBe(false);
    });
    await expect(asOwner(`delete from audit.audit_log where company_id = '${owner.ctx.companyId}'`)).rejects.toMatchObject({ code: 'JB900' });
    await expect(t.db.withContext(owner.ctx, async (trx) => {
      await sql`select set_config('app.purging', 'on', true)`.execute(trx);
      await sql`update iam.role_assignment set revoked_at = now() where membership_id = ${owner.ctx.membershipId}`.execute(trx);
    })).rejects.toMatchObject({ code: 'JB011' });
  });

  describe('preuve d\'accord', () => {
    const proofs = (s: Session) => asOwner<{ purpose: string; version: string }>('select purpose, version from platform.consent_record where user_id = $1 order by purpose desc', [s.ctx.userId]);
    const both = [{ purpose: 'terms', version: AGREED.termsVersion }, { purpose: 'privacy_policy', version: AGREED.privacyPolicyVersion }];

    it('la version acceptée est gardée à l\'inscription ; un texte qui a changé doit être relu', async () => {
      expect(await proofs(owner)).toEqual(both);
      const body = { legalName: 'Neuve', displayName: 'Neuve', countryCode: 'TG', currency: 'XOF', timezone: 'Africa/Lome', ownerFirstName: 'A', ownerLastName: 'B', email: `n${uniq()}@demo.test`, password: PASSWORD, ...AGREED };
      const send = (over: object) => t.http.post('/auth/register-company').send({ ...body, ...over });
      expect(answer(await send({ termsVersion: 'ancienne' }))).toEqual([409, 'terms_changed']);
      expect(answer(await send({ privacyPolicyVersion: 'ancienne' }))).toEqual([409, 'privacy_policy_changed']);
      expect(answer(await send({ termsVersion: undefined }))).toEqual([400, 'validation_error']);
      expect(await count('platform.user_account where email = $1', body.email)).toBe(0);
    });

    it('et à l\'invitation, avec ou sans compte existant', async () => {
      const id = await t.addEmployee(owner);
      const { body } = await t.post(`/employees/${id}/invitation`, owner, { delivery: 'link', email: `i${uniq()}@demo.test` });
      const token = body.link.split('#token=')[1];
      expect((await t.http.post('/invitations/preview').send({ token })).body).toMatchObject(AGREED);
      expect(answer(await t.http.post('/invitations/confirm').send({ token, ...AGREED, termsVersion: 'ancienne' }))).toEqual([409, 'terms_changed']);
      const done = await t.http.post('/invitations/accept').send({ token, password: PASSWORD, ...AGREED });
      expect(await proofs(t.session(done.body.accessToken))).toEqual(both);
    });

    it('les deux textes existent dans les deux langues, avec les mêmes parties', async () => {
      for (const path of ['terms', 'privacy-policy']) {
        const [fr, en] = [(await t.http.get(`/legal/${path}`)).body, (await t.http.get(`/legal/${path}?lang=en`)).body];
        expect([fr.version, fr.sections.length]).toEqual([en.version, en.sections.length]);
        expect(fr.sections[0].title).not.toBe(en.sections[0].title);
      }
    });
  });
});
