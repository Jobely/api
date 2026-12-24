import { asOwner, createTestApp, PASSWORD, Session, TestApp, uniq } from './helpers';
import { sql } from 'kysely';
import { PRIVACY_POLICY_VERSION } from '../src/legal/privacy-policy';
import { MAX_EMAILS_PER_DAY } from '../src/invitations/invitations.service';

const NEW_PASSWORD = 'Nouveau-Motdepasse-2026';
const mail = () => `invite${uniq()}@demo.test`;
const tokenOf = (link: string) => new URL(link).hash.replace('#token=', '');

describe('Employés : création et invitations', () => {
  let t: TestApp;
  let owner: Session;
  beforeAll(async () => { t = await createTestApp(); });
  beforeEach(async () => {
    owner = await t.registerCompany();
    Object.assign(t.mailer, { fail: false, configured: true, sent: [] });
  });
  afterAll(async () => { await t.app.close(); });

  const result = (r: { status: number; body: { code?: string } }) => [r.status, r.body.code];
  const create = async (body: object = {}, s = owner) => {
    const r = await t.post('/employees', s, { firstName: 'Afi', lastName: 'Lawson', ...body });
    expect(r.status).toBe(201);
    return r.body as { id: string; status: string };
  };
  const invite = (id: string, body: object, s = owner) => t.post(`/employees/${id}/invitation`, s, body);
  const inviteLink = async (id: string, email = mail()) => {
    const r = await invite(id, { delivery: 'link', email });
    expect(r.status).toBe(201);
    return { email, token: tokenOf(r.body.link) };
  };
  const accept = (token: string, password = NEW_PASSWORD, privacyPolicyVersion: string | undefined = PRIVACY_POLICY_VERSION) =>
    t.http.post('/invitations/accept').send({ token, password, privacyPolicyVersion });
  const status = async (id: string) => (await t.get(`/employees/${id}`, owner)).body.status;
  const actions = async (s = owner) => (await t.db.withContext(s.ctx, (trx) =>
    trx.selectFrom('audit.audit_log').select(['action', 'details']).orderBy('id').execute()));
  const verifiedAt = async (email: string) => (await t.db.withAuthFlow((trx) => sql<{ v: Date | null }>`
    select email_verified_at as v from platform.user_account where email = ${email}`.execute(trx))).rows[0].v;

  describe('création', () => {
    it('crée une fiche active, sans compte, et l\'inscrit dans l\'audit', async () => {
      const departmentId = await t.addDepartment(owner, 'Bois');
      const r = await t.post('/employees', owner, {
        firstName: ' Afi ', lastName: 'Lawson', jobTitle: 'Menuisière', workEmail: 'AFI@Demo.test', employeeNumber: 'E-1', hiredOn: '2026-02-28', departmentId,
      });
      expect(r.status).toBe(201);
      expect(r.body).toMatchObject({
        firstName: 'Afi', status: 'active', hasAccount: false, workEmail: 'afi@demo.test', hiredOn: '2026-02-28', department: { name: 'Bois' },
      });
      expect(r.body).not.toHaveProperty('visible');
      expect((await actions()).map((a) => a.action)).toContain('employee.created');
    });

    it.each([
      [{ firstName: '' }], [{ hiredOn: '2026-02-30' }], [{ workEmail: 'x' }], [{ status: 'archived' }], [{ companyId: 'x' }],
      [{ departmentId: '00000000-0000-4000-8000-000000000000' }], [{ establishmentId: '00000000-0000-4000-8000-000000000000' }],
    ])('rejette %j (400)', async (body) => {
      expect(result(await t.post('/employees', owner, { firstName: 'A', lastName: 'B', ...body }))).toEqual([400, 'validation_error']);
    });

    it('refuse un département d\'une autre entreprise et un matricule déjà pris', async () => {
      const other = await t.registerCompany();
      const departmentId = await t.addDepartment(other, 'Ailleurs');
      expect(result(await t.post('/employees', owner, { firstName: 'A', lastName: 'B', departmentId }))).toEqual([400, 'validation_error']);
      await create({ employeeNumber: 'E-1' });
      expect(result(await t.post('/employees', owner, { firstName: 'A', lastName: 'B', employeeNumber: 'E-1' }))).toEqual([409, 'employee_number_taken']);
    });

    it('applique la limite de la formule, y compris pour des créations simultanées', async () => {
      for (let i = 0; i < 7; i++) await t.addEmployee(owner); // 8 avec le propriétaire, limite : 10
      const rs = await Promise.all([1, 2, 3, 4, 5].map(() => t.post('/employees', owner, { firstName: 'A', lastName: 'B' })));
      expect(rs.filter((r) => r.status === 201)).toHaveLength(2);
      expect(rs.filter((r) => r.status === 409 && r.body.code === 'employee_limit_reached')).toHaveLength(3);
    });

    it('employé simple : 403 ; droit limité à un département : uniquement dans celui-ci', async () => {
      const employee = await t.addMember(owner, 'employee');
      expect(result(await t.post('/employees', employee, { firstName: 'A', lastName: 'B' }))).toEqual([403, 'permission_denied']);
      const bois = await t.addDepartment(owner, 'Bois');
      const metal = await t.addDepartment(owner, 'Métal');
      const hr = await t.addMember(owner, 'hr_manager', { type: 'department', id: bois });
      await create({ departmentId: bois }, hr);
      for (const body of [{}, { departmentId: metal }]) {
        expect(result(await t.post('/employees', hr, { firstName: 'X', lastName: 'Interdit', ...body }))).toEqual([403, 'permission_denied']);
      }
      expect((await t.get('/employees?search=Interdit', owner)).body.items).toEqual([]);
      expect((await actions()).filter((a) => a.details.reason === 'out_of_scope')).toHaveLength(2);
    });
  });

  describe('invitation', () => {
    it('lien : renvoyé une fois, jeton haché en base, adresse NON vérifiée après acceptation', async () => {
      const { id } = await create();
      const email = mail();
      const r = await invite(id, { delivery: 'link', email });
      expect(r.status).toBe(201);
      expect(r.body.link).toMatch(/^https:\/\/app\.demo\.test\/invitation#token=[\w-]{43}$/);
      expect(t.mailer.sent).toHaveLength(0);
      expect(await status(id)).toBe('pending');
      const token = tokenOf(r.body.link);
      const stored = await t.db.withContext(owner.ctx, (trx) => sql<{ h: string }>`select encode(token_hash,'escape') h from platform.invitation`.execute(trx));
      expect(JSON.stringify(stored.rows)).not.toContain(token);
      expect(JSON.stringify(await actions())).not.toContain(token);

      const preview = await t.http.post('/invitations/preview').send({ token });
      expect(preview.body).toMatchObject({ companyName: 'Atelier', firstName: 'Afi', email, accountExists: false });

      const ok = await accept(token);
      expect(ok.status).toBe(200);
      expect(ok.body).toMatchObject({ status: 'authenticated', company: { id: owner.ctx.companyId } });
      const me = await t.get('/me', t.session(ok.body.accessToken));
      expect(me.body.employee.id).toBe(id);
      expect(me.body.permissions).toEqual(['attendance.submit', 'attendance.view', 'employees.view', 'leave.request', 'leave.view', 'organization.view', 'schedules.view']);
      expect(await status(id)).toBe('active');
      expect(await verifiedAt(email)).toBeNull();
      expect((await t.http.post('/auth/login').send({ email, password: NEW_PASSWORD })).status).toBe(200);
      expect(result(await accept(token))).toEqual([404, 'invitation_invalid']); // usage unique
      expect((await actions()).map((a) => a.action)).toEqual(expect.arrayContaining(['invitation.created', 'invitation.accepted']));
    });

    it('e-mail : le lien n\'est jamais montré à l\'administrateur ; l\'adresse est vérifiée après acceptation', async () => {
      const email = mail();
      const { id } = await create({ firstName: '<b>Afi</b>', workEmail: email });
      const r = await invite(id, { delivery: 'email' });
      expect(r.status).toBe(201);
      expect(r.body).toEqual({ email, delivery: 'email', expiresAt: expect.any(String) });
      expect(t.mailer.sent).toHaveLength(1);
      expect(t.mailer.sent[0].to.email).toBe(email);
      expect(t.mailer.sent[0].html).toContain('&lt;b&gt;Afi');
      expect(t.mailer.sent[0].html).not.toContain('<b>Afi');
      const token = /#token=([\w-]{43})/.exec(t.mailer.sent[0].html)![1];
      expect((await accept(token)).status).toBe(200);
      expect(await verifiedAt(email)).toBeInstanceOf(Date);
    });

    it('panne du prestataire : 502, invitation annulée, puis partage manuel possible', async () => {
      const { id } = await create({ workEmail: mail() });
      t.mailer.fail = true;
      expect(result(await invite(id, { delivery: 'email' }))).toEqual([502, 'email_delivery_failed']);
      expect(await status(id)).toBe('active');
      expect((await actions()).map((a) => a.action)).toContain('invitation.email_failed');
      expect((await invite(id, { delivery: 'link' })).status).toBe(201);
    });

    it('prestataire non configuré : 503 sans rien créer', async () => {
      const { id } = await create({ workEmail: mail() });
      t.mailer.configured = false;
      expect(result(await invite(id, { delivery: 'email' }))).toEqual([503, 'email_not_configured']);
      expect(await status(id)).toBe('active');
    });

    it('renouveler annule l\'ancien lien ; annuler rend la fiche active', async () => {
      const { id } = await create();
      const first = await inviteLink(id);
      const second = await inviteLink(id, first.email);
      expect(result(await accept(first.token))).toEqual([404, 'invitation_invalid']);
      expect((await t.del(`/employees/${id}/invitation`, owner)).status).toBe(204);
      expect(await status(id)).toBe('active');
      expect(result(await accept(second.token))).toEqual([404, 'invitation_invalid']);
      expect(result(await t.del(`/employees/${id}/invitation`, owner))).toEqual([404, 'invitation_invalid']);
    });

    it('invitation expirée, jeton inconnu, essai terminé', async () => {
      const { id } = await create();
      const { token } = await inviteLink(id);
      expect(result(await accept('x'.repeat(43)))).toEqual([404, 'invitation_invalid']);
      await t.setSubscription(owner, 'trialing', new Date(Date.now() - 1000));
      expect(result(await accept(token))).toEqual([402, 'subscription_restricted']);
      await t.setSubscription(owner, 'active', null, new Date(Date.now() + 3_600_000));
      await t.db.withContext(owner.ctx, (trx) => sql`update platform.invitation set expires_at = now()`.execute(trx));
      expect(result(await accept(token))).toEqual([404, 'invitation_invalid']);
      expect((await t.http.post('/invitations/preview').send({ token })).status).toBe(404);
    });

    it('nouveau compte : mot de passe faible refusé, l\'invitation reste utilisable', async () => {
      const { token } = await inviteLink((await create()).id);
      expect(result(await accept(token, 'faible'))).toEqual([400, 'validation_error']);
      expect((await accept(token)).status).toBe(200);
    });

    it('compte existant : exige son mot de passe actuel et ne le remplace jamais', async () => {
      const other = await t.registerCompany();
      const email = (await t.get('/me', other)).body.user.email;
      const { token } = await inviteLink((await create()).id, email);
      expect((await t.http.post('/invitations/preview').send({ token })).body.accountExists).toBe(true);
      expect(result(await accept(token, NEW_PASSWORD))).toEqual([401, 'invalid_credentials']);
      expect((await accept(token, PASSWORD)).status).toBe(200);
      const login = await t.http.post('/auth/login').send({ email, password: PASSWORD });
      expect(login.body.status).toBe('company_selection_required');
      expect(login.body.companies).toHaveLength(2);
    });

    it('politique de confidentialité : la version lue est exigée, contrôlée et conservée', async () => {
      const { token } = await inviteLink((await create()).id);
      const shown = (await t.http.post('/invitations/preview').send({ token })).body.privacyPolicyVersion;
      expect((await t.http.get('/legal/privacy-policy')).body.version).toBe(shown);
      expect(result(await t.http.post('/invitations/accept').send({ token, password: NEW_PASSWORD }))).toEqual([400, 'validation_error']);
      expect(result(await accept(token, NEW_PASSWORD, 'ancienne'))).toEqual([409, 'privacy_policy_changed']);
      expect((await accept(token, NEW_PASSWORD, shown)).status).toBe(200);
      expect(await asOwner('select privacy_policy_version as v from platform.invitation where company_id = $1 and accepted_at is not null', [owner.ctx.companyId]))
        .toEqual([{ v: shown }]);
      // La base refuse aussi l'ancien chemin, sans version.
      await expect(t.db.withAuthFlow((trx) => sql`select * from platform.accept_invitation(''::bytea, null, 'x')`.execute(trx))).rejects.toMatchObject({ code: '42501' });
    });

    it('deux acceptations simultanées : une seule réussit', async () => {
      const { token } = await inviteLink((await create()).id);
      const rs = await Promise.all([accept(token), accept(token), accept(token)]);
      expect(rs.map((r) => r.status).sort()).toEqual([200, 404, 404]);
    });

    it('refuse : déjà membre, adresse déjà utilisée ou déjà invitée, sans adresse, archivé', async () => {
      const member = await t.addMember(owner, 'employee');
      expect(result(await invite(member.employeeId, { delivery: 'link' }))).toEqual([409, 'already_member']);
      const a = await create();
      const b = await create();
      const memberEmail = (await t.get('/me', member)).body.user.email;
      expect(result(await invite(a.id, { delivery: 'link', email: memberEmail }))).toEqual([409, 'email_unavailable']);
      const { email } = await inviteLink(a.id);
      expect(result(await invite(b.id, { delivery: 'link', email }))).toEqual([409, 'email_unavailable']);
      expect(result(await invite(b.id, { delivery: 'link' }))).toEqual([400, 'validation_error']);
      expect(result(await invite(b.id, { delivery: 'link', email: mail(), role: 'company_owner' }))).toEqual([400, 'validation_error']);
      const archived = await t.addEmployee(owner, { status: 'archived', email: mail() });
      expect(result(await invite(archived, { delivery: 'link' }))).toEqual([409, 'employee_archived']);
    });

    it('limite le nombre d\'e-mails par jour ; le partage manuel reste possible', async () => {
      const { id } = await create({ workEmail: mail() });
      await t.db.withContext(owner.ctx, (trx) => sql`
        insert into platform.invitation (company_id, email, token_hash, expires_at, revoked_at, delivery)
        select ${owner.ctx.companyId}, i || '@demo.test', sha256(convert_to(${uniq()} || i::text, 'UTF8')), now(), now(), 'email'
        from generate_series(1, ${MAX_EMAILS_PER_DAY}::int) i`.execute(trx));
      expect(result(await invite(id, { delivery: 'email' }))).toEqual([429, 'rate_limited']);
      expect((await invite(id, { delivery: 'link' })).status).toBe(201);
    });

    it('droits et isolation : employé simple 403, hors périmètre et autre entreprise 404', async () => {
      const { id } = await create();
      const employee = await t.addMember(owner, 'employee');
      expect(result(await invite(id, { delivery: 'link', email: mail() }, employee))).toEqual([403, 'permission_denied']);
      expect((await t.del(`/employees/${id}/invitation`, employee)).status).toBe(403);
      const bois = await t.addDepartment(owner, 'Bois');
      const hr = await t.addMember(owner, 'hr_manager', { type: 'department', id: bois });
      expect(result(await invite(id, { delivery: 'link', email: mail() }, hr))).toEqual([404, 'employee_not_found']);
      const other = await t.registerCompany();
      expect(result(await invite(id, { delivery: 'link', email: mail() }, other))).toEqual([404, 'employee_not_found']);
      await inviteLink(id);
      expect(result(await t.del(`/employees/${id}/invitation`, other))).toEqual([404, 'employee_not_found']);
      expect(await status(id)).toBe('pending');
      expect((await t.http.post(`/employees/${id}/invitation`).send({ delivery: 'link' })).status).toBe(401);
    });
  });
});
