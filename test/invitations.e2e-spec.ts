import { asOwner, createTestApp, PASSWORD, Session, TestApp, uniq } from './helpers';
import { sql } from 'kysely';
import { loadEnv } from '../src/config/env';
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
      expect(r.body.link).toMatch(/^https:\/\/app\.demo\.test\/invitation\/#token=[\w-]{43}$/);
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
      expect(me.body.permissions).toEqual(['attendance.submit', 'attendance.view', 'employees.view', 'leave.request', 'leave.view', 'organization.view', 'payroll.own.view', 'schedules.view']);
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

  describe('page web et mot de passe provisoire', () => {
    const OWN = 'Choisi-Par-Moi-2026';
    const preview = async (token: string) => (await t.http.post('/invitations/preview').send({ token })).body;
    const confirm = (token: string, body: object = {}) =>
      t.http.post('/invitations/confirm').send({ token, privacyPolicyVersion: PRIVACY_POLICY_VERSION, ...body });
    const login = (email: string, password: string) => t.http.post('/auth/login').send({ email, password });
    const change = (s: Session, body: object) => t.post('/auth/change-password', s, body);
    const expire = (email: string) => asOwner('update platform.user_account set temporary_password_expires_at = now() where email = $1', [email]);
    /** Invité ayant accepté sur la page, sans s'être encore connecté. */
    const confirmed = async () => {
      const { id } = await create();
      const { email, token } = await inviteLink(id);
      const r = await confirm(token);
      expect(r.status).toBe(200);
      return { id, email, token, password: r.body.temporaryPassword as string, body: r.body };
    };

    it('sert la page sans le jeton, avec une politique de sécurité stricte', async () => {
      const page = await t.http.get('/invitation/');
      expect(page.status).toBe(200);
      expect(page.headers['content-type']).toContain('text/html');
      expect(page.headers['content-security-policy']).toMatch(/default-src 'none'; script-src 'self'/);
      expect(page.headers['content-security-policy']).not.toMatch(/unsafe-inline|upgrade-insecure/);
      expect(page.text).not.toMatch(/<script>| style=| onclick=/); // sinon bloqué par cette politique
      for (const f of ['app.js', 'style.css', 'logo.png', 'icon.png']) expect((await t.http.get(`/invitation/${f}`)).status).toBe(200);
      expect((await t.http.get('/invitation')).headers.location).toBe('/invitation/');
    });

    it('parcours complet : provisoire, tout est bloqué, changement, accès normal', async () => {
      const { id, email, token, password, body } = await confirmed();
      expect(body).toEqual({ email, temporaryPassword: expect.stringMatching(/^[A-Za-z2-9]{4}-[A-Za-z2-9]{4}-[A-Za-z2-9]{4}$/), expiresAt: expect.any(String) });
      expect(new Date(body.expiresAt).getTime()).toBeGreaterThan(Date.now() + 6.9 * 86_400_000);
      expect(await status(id)).toBe('active');
      expect(JSON.stringify(await asOwner('select * from platform.user_account where email = $1', [email]))).not.toContain(password);
      expect(JSON.stringify(await actions())).not.toContain(password);

      const s = t.session((await login(email, password)).body.accessToken);
      expect((await t.get('/me', s)).body).toMatchObject({ passwordChangeRequired: true, employee: { id } });
      for (const r of [await t.get('/employees', s), await t.get('/subscription', s), await t.post('/employees', s, { firstName: 'A', lastName: 'B' })]) {
        expect(result(r)).toEqual([403, 'password_change_required']);
      }
      expect(result(await change(s, { newPassword: 'faible' }))).toEqual([400, 'validation_error']);
      expect(result(await change(s, { newPassword: password }))).toEqual([400, 'validation_error']); // identique
      expect((await change(s, { newPassword: OWN })).status).toBe(204);

      expect((await t.get('/me', s)).body.passwordChangeRequired).toBe(false);
      expect((await t.get('/employees', s)).status).toBe(200);
      expect(result(await login(email, password))).toEqual([401, 'invalid_credentials']);
      expect((await login(email, OWN)).status).toBe(200);
      // Le lien ne peut plus rien faire une fois le mot de passe choisi.
      expect(result(await confirm(token))).toEqual([404, 'invitation_invalid']);
      expect((await t.http.post('/invitations/preview').send({ token })).status).toBe(404);
      expect((await actions()).map((a) => a.action)).toEqual(expect.arrayContaining(['invitation.accepted', 'account.credentials_changed']));
    });

    it('chaque personne reçoit un mot de passe différent', async () => {
      expect((await confirmed()).password).not.toBe((await confirmed()).password);
    });

    it('rouvrir le lien renouvelle le mot de passe provisoire et ferme les sessions ouvertes', async () => {
      const { email, token, password } = await confirmed();
      const s = t.session((await login(email, password)).body.accessToken);
      expect(await preview(token)).toMatchObject({ passwordPending: true });
      expect(result(await accept(token))).toEqual([404, 'invitation_invalid']);
      const again = await confirm(token);
      expect(again.body.temporaryPassword).not.toBe(password);
      expect(result(await login(email, password))).toEqual([401, 'invalid_credentials']);
      expect(result(await t.get('/me', s))).toEqual([401, 'session_revoked']);
      expect((await login(email, again.body.temporaryPassword)).status).toBe(200);
      expect((await actions()).map((a) => a.action)).toContain('invitation.temporary_access_renewed');
    });

    it('mot de passe provisoire expiré : connexion refusée, puis nouvelle invitation possible', async () => {
      const { id, email, password } = await confirmed();
      await expire(email);
      expect(result(await login(email, 'Autre-Motdepasse-1'))).toEqual([401, 'invalid_credentials']); // rien n'est révélé sans le bon
      expect(result(await login(email, password))).toEqual([403, 'temporary_password_expired']);
      const r = await invite(id, { delivery: 'link', email: mail() });
      expect(r.status).toBe(201);
      expect(r.body.email).toBe(email); // toujours l'adresse du compte
      expect(await status(id)).toBe('active');
      const renewed = await confirm(tokenOf(r.body.link));
      const s = t.session((await login(email, renewed.body.temporaryPassword)).body.accessToken);
      expect((await change(s, { newPassword: OWN })).status).toBe(204);
      expect(result(await invite(id, { delivery: 'link' }))).toEqual([409, 'already_member']);
    });

    it('compte existant : mot de passe actuel exigé, jamais remplacé, aucun provisoire', async () => {
      const other = await t.registerCompany();
      const email = (await t.get('/me', other)).body.user.email;
      const { token } = await inviteLink((await create()).id, email);
      expect(result(await confirm(token))).toEqual([400, 'validation_error']);
      expect(result(await confirm(token, { password: 'Faux-Motdepasse-1' }))).toEqual([401, 'invalid_credentials']);
      expect((await confirm(token, { password: PASSWORD })).body).toEqual({ email, temporaryPassword: null, expiresAt: null });
      expect((await login(email, PASSWORD)).body.companies).toHaveLength(2);
      expect((await t.get('/me', other)).body.passwordChangeRequired).toBe(false);
    });

    it('isolation : une autre entreprise ne peut ni renouveler ni rattacher un compte provisoire', async () => {
      const { email, password, token } = await confirmed();
      const other = await t.registerCompany();
      const elsewhere = await t.post('/employees', other, { firstName: 'Afi', lastName: 'Lawson' });
      const link = tokenOf((await invite(elsewhere.body.id, { delivery: 'link', email }, other)).body.link);
      expect(await preview(link)).toMatchObject({ accountExists: true, passwordPending: false });
      expect(result(await confirm(link))).toEqual([400, 'validation_error']);
      expect(result(await confirm(link, { password }))).toEqual([403, 'password_change_required']);
      expect(result(await accept(link, password))).toEqual([403, 'password_change_required']);
      await expect(t.db.withAuthFlow((trx) => sql`select * from platform.accept_invitation_temporary(sha256(convert_to(${link}, 'UTF8')), 'x', 'v', 7)`.execute(trx))).rejects.toMatchObject({ code: 'JB020' });
      const member = await asOwner<{ id: string }>('select m.id from platform.membership m join platform.user_account u on u.id = m.user_id where u.email = $1', [email]);
      const seen = await t.db.withContext(other.ctx, (trx) => sql<{ e: string | null }>`select platform.member_awaiting_password(${member[0].id}) e`.execute(trx));
      expect(seen.rows[0].e).toBeNull();
      expect((await login(email, password)).status).toBe(200);
      expect(await preview(token)).toMatchObject({ passwordPending: true });
    });

    it('archivé, abonnement terminé, politique dépassée : aucun mot de passe', async () => {
      const a = await confirmed();
      expect(result(await confirm(a.token, { privacyPolicyVersion: 'ancienne' }))).toEqual([409, 'privacy_policy_changed']);
      await t.setSubscription(owner, 'trialing', new Date(Date.now() - 1000));
      expect(result(await confirm(a.token))).toEqual([402, 'subscription_restricted']);
      // Le changement reste possible : il ne donne accès à aucune donnée de l'entreprise.
      const s = t.session((await login(a.email, a.password)).body.accessToken);
      expect((await change(s, { newPassword: OWN })).status).toBe(204);
      expect(result(await t.get('/employees', s))).toEqual([402, 'subscription_restricted']);
      await t.setSubscription(owner, 'active', null, new Date(Date.now() + 3_600_000));
      const b = await confirmed();
      expect((await t.post(`/employees/${b.id}/archive`, owner)).status).toBeLessThan(300);
      expect(result(await confirm(b.token))).toEqual([404, 'invitation_invalid']);
    });

    it('double envoi simultané : le dernier mot de passe affiché reste utilisable', async () => {
      const { email, token } = await inviteLink((await create()).id);
      const rs = await Promise.all([confirm(token), confirm(token)]);
      const passwords = rs.filter((r) => r.status === 200).map((r) => r.body.temporaryPassword);
      expect(passwords.length).toBeGreaterThan(0);
      const logins = await Promise.all(passwords.map((p) => login(email, p)));
      expect(logins.filter((r) => r.status === 200)).toHaveLength(1);
    });

    it('changement volontaire : mot de passe actuel exigé, autres sessions fermées, verrouillage', async () => {
      const email = (await t.get('/me', owner)).body.user.email;
      const elsewhere = t.session((await login(email, PASSWORD)).body.accessToken);
      expect(result(await change(owner, { newPassword: OWN }))).toEqual([400, 'validation_error']);
      expect(result(await change(owner, { currentPassword: 'Faux-Motdepasse-1', newPassword: OWN }))).toEqual([400, 'current_password_invalid']);
      expect((await t.http.post('/auth/change-password').send({ newPassword: OWN })).status).toBe(401);
      expect((await change(owner, { currentPassword: PASSWORD, newPassword: OWN })).status).toBe(204);
      expect((await t.get('/me', owner)).status).toBe(200);
      expect(result(await t.get('/me', elsewhere))).toEqual([401, 'session_revoked']);
      for (let i = 0; i < 5; i++) await change(owner, { currentPassword: 'Faux-Motdepasse-1', newPassword: PASSWORD });
      expect(result(await change(owner, { currentPassword: OWN, newPassword: PASSWORD }))).toEqual([429, 'rate_limited']);
    });

    it('e-mail : lien web, version texte ; adresses des magasins transmises telles que configurées', async () => {
      const { id } = await create({ workEmail: mail(), firstName: 'Afi' });
      expect((await invite(id, { delivery: 'email' })).status).toBe(201);
      const { html, text } = t.mailer.sent[0];
      const link = /https:\/\/app\.demo\.test\/invitation\/#token=[\w-]{43}/;
      expect(html).toMatch(link);
      expect(text).toMatch(link);
      expect(html).not.toContain('jobely://');
      expect((await preview(link.exec(text!)![0].split('=')[1])).apps).toEqual({ ios: null, android: 'https://play.google.com/store/apps/details?id=test.jobely' });
    });

    it('configuration : refuse un lien d\'application, et http en production', () => {
      const env = (over: Record<string, string>) => {
        const before = { ...process.env };
        Object.assign(process.env, over);
        try { return loadEnv(); } finally { process.env = before; }
      };
      expect(() => env({ INVITATION_URL: 'jobely://app/activate' })).toThrow('INVITATION_URL');
      expect(env({ INVITATION_URL: 'http://192.168.1.10:3000/invitation/' }).invitationUrl).toContain('192.168');
      expect(() => env({ NODE_ENV: 'production', PAYMENT_PROVIDER: 'none', INVITATION_URL: 'http://a.test/' })).toThrow('INVITATION_URL');
      expect(() => env({ APP_STORE_URL: 'http://apps.apple.com/x' })).toThrow('APP_STORE_URL');
    });
  });
});
