import { createTestApp, PASSWORD, Session, TestApp, uniq } from './helpers';
import { sql } from 'kysely';
import { PRIVACY_POLICY_VERSION } from '../src/legal/privacy-policy';

describe('Employés : modification, archivage et réintégration', () => {
  let t: TestApp;
  let owner: Session;
  beforeAll(async () => { t = await createTestApp(); });
  beforeEach(async () => { owner = await t.registerCompany(); });
  afterAll(async () => { await t.app.close(); });

  const result = (r: { status: number; body: { code?: string } }) => [r.status, r.body.code];
  const patch = (id: string, body: object, s = owner) => t.patch(`/employees/${id}`, s, body);
  const archive = (id: string, s = owner, body: object = {}) => t.post(`/employees/${id}/archive`, s, body);
  const restore = (id: string, s = owner) => t.post(`/employees/${id}/restore`, s);
  const audits = async (action: string) => (await t.db.withContext(owner.ctx, (trx) =>
    trx.selectFrom('audit.audit_log').select(['resource_id', 'details']).where('action', '=', action).execute()));
  const emailOf = async (s: Session) => (await t.get('/me', s)).body.user.email as string;
  const login = (email: string) => t.http.post('/auth/login').send({ email, password: PASSWORD });
  const today = () => new Date().toISOString().slice(0, 10); // Africa/Lome = UTC

  describe('modification', () => {
    it('change les champs fournis, efface ceux à null, laisse les autres ; audite sans les valeurs', async () => {
      const id = await t.addEmployee(owner, { email: 'afi@demo.test', number: 'E-1', hiredOn: '2026-01-31' });
      const departmentId = await t.addDepartment(owner, 'Bois');
      const r = await patch(id, { jobTitle: ' Menuisière ', employeeNumber: null, departmentId });
      expect(r.status).toBe(200);
      expect(r.body).toMatchObject({
        firstName: 'Afi', jobTitle: 'Menuisière', employeeNumber: null, workEmail: 'afi@demo.test', hiredOn: '2026-01-31', department: { name: 'Bois' },
      });
      const rows = await audits('employee.updated');
      expect(rows).toHaveLength(1);
      expect(rows[0].details).toEqual({ fields: 'jobTitle,employeeNumber,departmentId' });
    });

    it.each([
      [{}], [{ firstName: null }], [{ lastName: '' }], [{ status: 'archived' }], [{ membershipId: 'x' }], [{ hiredOn: '2026-13-01' }],
      [{ departmentId: '00000000-0000-4000-8000-000000000000' }],
    ])('rejette %j (400)', async (body) => {
      expect(result(await patch(await t.addEmployee(owner), body))).toEqual([400, 'validation_error']);
    });

    it('matricule déjà pris, fiche archivée, fiche inconnue', async () => {
      await t.addEmployee(owner, { number: 'E-1' });
      const id = await t.addEmployee(owner);
      expect(result(await patch(id, { employeeNumber: 'E-1' }))).toEqual([409, 'employee_number_taken']);
      expect(result(await patch(await t.addEmployee(owner, { status: 'archived' }), { jobTitle: 'X' }))).toEqual([409, 'employee_archived']);
      expect(result(await patch('00000000-0000-4000-8000-000000000000', { jobTitle: 'X' }))).toEqual([404, 'employee_not_found']);
    });

    it('droits : un employé ne modifie rien, pas même sa fiche ; un RH de département reste dans le sien', async () => {
      const employee = await t.addMember(owner, 'employee');
      expect(result(await patch(employee.employeeId, { jobTitle: 'Directeur' }, employee))).toEqual([403, 'permission_denied']);

      const bois = await t.addDepartment(owner, 'Bois');
      const metal = await t.addDepartment(owner, 'Métal');
      const inside = await t.addEmployee(owner, { departmentId: bois });
      const outside = await t.addEmployee(owner, { departmentId: metal });
      const hr = await t.addMember(owner, 'hr_manager', { type: 'department', id: bois });
      expect((await patch(inside, { jobTitle: 'OK' }, hr)).status).toBe(200);
      expect(result(await patch(outside, { jobTitle: 'X' }, hr))).toEqual([404, 'employee_not_found']);
      expect(result(await patch(inside, { departmentId: metal }, hr))).toEqual([403, 'permission_denied']);
      expect((await t.get(`/employees/${inside}`, owner)).body.department.name).toBe('Bois');
      expect((await audits('access.denied')).filter((a) => a.details.reason === 'out_of_scope')).toHaveLength(2);
    });
  });

  describe('archivage', () => {
    it('coupe l\'accès immédiatement (jeton, refresh, connexion) sans rien supprimer', async () => {
      const hr = await t.addMember(owner, 'hr_manager');
      const email = await emailOf(hr);
      const refreshToken = (await login(email)).body.refreshToken;
      const r = await archive(hr.employeeId);
      expect(r.status).toBe(200);
      expect(r.body).toMatchObject({ status: 'archived', leftOn: today(), hasAccount: true });

      expect(result(await t.get('/me', hr))).toEqual([401, 'session_revoked']);
      expect((await t.http.post('/auth/refresh').send({ refreshToken })).status).toBe(401);
      expect(result(await login(email))).toEqual([403, 'no_active_company']);
      expect((await t.get(`/employees/${hr.employeeId}`, owner)).body.status).toBe('archived');
      expect(result(await archive(hr.employeeId))).toEqual([409, 'employee_archived']);
      expect(await audits('employee.archived')).toHaveLength(1);
    });

    it('n\'affecte pas le compte de la personne dans une autre entreprise', async () => {
      const other = await t.registerCompany();
      const email = await emailOf(other);
      const id = await t.addEmployee(owner);
      const link = (await t.post(`/employees/${id}/invitation`, owner, { delivery: 'link', email })).body.link;
      expect((await t.http.post('/invitations/accept').send({ token: link.split('#token=')[1], password: PASSWORD, privacyPolicyVersion: PRIVACY_POLICY_VERSION })).status).toBe(200);
      expect((await archive(id)).status).toBe(200);
      expect((await t.get('/employees', other)).status).toBe(200);
    });

    it('annule l\'invitation en cours et libère une place de la formule', async () => {
      for (let i = 0; i < 8; i++) await t.addEmployee(owner);
      const id = await t.addEmployee(owner); // 10 sur 10
      const body = { firstName: 'A', lastName: 'B' };
      expect(result(await t.post('/employees', owner, body))).toEqual([409, 'employee_limit_reached']);
      const link = (await t.post(`/employees/${id}/invitation`, owner, { delivery: 'link', email: `i${uniq()}@demo.test` })).body.link;
      expect((await archive(id)).status).toBe(200);
      expect((await t.http.post('/invitations/preview').send({ token: link.split('#token=')[1] })).status).toBe(404);
      expect((await t.post('/employees', owner, body)).status).toBe(201);
      expect(result(await restore(id))).toEqual([409, 'employee_limit_reached']);
    });

    it('date de départ : fournie, future, avant l\'embauche, ou embauche à venir', async () => {
      const id = await t.addEmployee(owner, { hiredOn: '2026-02-01' });
      expect(result(await archive(id, owner, { leftOn: '2999-01-01' }))).toEqual([400, 'validation_error']);
      expect(result(await archive(id, owner, { leftOn: '2026-01-01' }))).toEqual([400, 'validation_error']);
      expect((await archive(id, owner, { leftOn: '2026-03-01' })).body.leftOn).toBe('2026-03-01');
      const future = await t.addEmployee(owner, { hiredOn: '2999-01-01' });
      const r = await t.http.post(`/employees/${future}/archive`).set('Authorization', `Bearer ${owner.token}`); // sans corps
      expect([r.status, r.body.leftOn]).toEqual([200, null]);
    });

    it('protège sa propre fiche et les propriétaires', async () => {
      const self = (await t.get('/me', owner)).body.employee.id;
      expect(result(await archive(self))).toEqual([403, 'cannot_archive_self']);
      const hr = await t.addMember(owner, 'hr_manager');
      expect(result(await archive(self, hr))).toEqual([403, 'owner_protected']);
      const second = await t.addMember(owner, 'company_owner');
      expect((await archive(second.employeeId)).status).toBe(200);
      expect((await t.get('/me', owner)).status).toBe(200);
    });

    it('deux propriétaires qui s\'archivent en même temps : il en reste toujours un', async () => {
      const second = await t.addMember(owner, 'company_owner');
      const self = (await t.get('/me', owner)).body.employee.id;
      const rs = await Promise.all([archive(second.employeeId, owner), archive(self, second)]);
      expect(rs.filter((r) => r.status === 200)).toHaveLength(1);
      const alive = [(await t.get('/me', owner)).status, (await t.get('/me', second)).status];
      expect(alive.sort()).toEqual([200, 401]);
    });

    it('droits et isolation', async () => {
      const id = await t.addEmployee(owner);
      const employee = await t.addMember(owner, 'employee');
      expect(result(await archive(id, employee))).toEqual([403, 'permission_denied']);
      expect(result(await restore(id, employee))).toEqual([403, 'permission_denied']);
      const other = await t.registerCompany();
      expect(result(await archive(id, other))).toEqual([404, 'employee_not_found']);
      expect(result(await patch(id, { jobTitle: 'X' }, other))).toEqual([404, 'employee_not_found']);
      expect((await t.http.post(`/employees/${id}/archive`)).status).toBe(401);
    });
  });

  describe('réintégration', () => {
    it('rend l\'accès avec le seul rôle employee, sans ranimer les anciennes sessions', async () => {
      const hr = await t.addMember(owner, 'hr_manager');
      const email = await emailOf(hr);
      await archive(hr.employeeId);
      const r = await restore(hr.employeeId);
      expect(r.status).toBe(200);
      expect(r.body).toMatchObject({ status: 'active', leftOn: null });
      expect(result(await t.get('/me', hr))).toEqual([401, 'session_revoked']);

      const back = t.session((await login(email)).body.accessToken);
      const me = await t.get('/me', back);
      expect(me.body.permissions).toContain('attendance.submit');
      expect(me.body.permissions).not.toContain('employees.create');
      expect(result(await restore(hr.employeeId))).toEqual([409, 'employee_not_archived']);
      expect(await audits('employee.restored')).toHaveLength(1);
    });

    it('une fiche sans compte redevient active et peut être invitée', async () => {
      const id = await t.addEmployee(owner, { email: `r${uniq()}@demo.test` });
      await archive(id);
      expect((await restore(id)).body).toMatchObject({ status: 'active', hasAccount: false });
      expect((await t.post(`/employees/${id}/invitation`, owner, { delivery: 'link' })).status).toBe(201);
    });

    it('ne réactive pas une appartenance suspendue', async () => {
      const m = await t.addMember(owner, 'employee');
      await archive(m.employeeId);
      await t.db.withContext(owner.ctx, (trx) => sql`update platform.membership set status = 'suspended' where id = ${m.ctx.membershipId}`.execute(trx));
      expect((await restore(m.employeeId)).status).toBe(200);
      const rows = await t.db.withContext(owner.ctx, (trx) => sql<{ status: string }>`
        select status from platform.membership where id = ${m.ctx.membershipId}`.execute(trx));
      expect(rows.rows[0].status).toBe('suspended');
    });
  });
});
