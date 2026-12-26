import { randomUUID } from 'crypto';
import { sql } from 'kysely';
import { asOwner, createTestApp, Session, TestApp } from './helpers';

const day = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);
type Member = Session & { employeeId: string };
interface Person { id: string }
interface Group { id: string; name: string; members: Person[]; leaders: Person[] }
interface RoleType {
  id: string; code: string; name: string; builtIn: boolean; active: boolean; rights: string[]; extent: string;
  holders: { id: string; groups: { id: string; name: string }[] }[];
}

describe('Groupes, chefs d\'équipe et responsabilités', () => {
  let t: TestApp;
  let owner: Session;
  let kossi: Member;
  let chief: Member;
  beforeAll(async () => { t = await createTestApp(); });
  beforeEach(async () => {
    owner = await t.registerCompany();
    kossi = await t.addMember(owner, 'employee');
    chief = await t.addMember(owner, 'employee');
  });
  afterAll(async () => { await t.app.close(); });

  const code = (r: { status: number; body: { code?: string } }) => [r.status, r.body.code];
  const field = (r: { status: number; body: { fields?: object[] } }) => { expect(r.status).toBe(400); return r.body.fields![0]; };
  const ids = (people: Person[]) => people.map((p) => p.id).sort();
  const groups = async (s = owner) => (await t.get('/groups', s)).body.items as Group[];
  const permissions = async (s: Session): Promise<string[]> => (await t.get('/me', s)).body.permissions;
  const seen = async (s: Session) => ids((await t.get('/employees', s)).body.items);
  const declare = async (s: Session, n = 1) => {
    const r = await t.declareHours(s, { date: day(n), start: '08:00', end: '12:00', breakMinutes: 0 });
    expect(r.status).toBe(201);
    return r.body.id as string;
  };
  const confirm = (s: Session, id: string) => t.post(`/time-entries/${id}/confirm`, s, { version: 1 });
  const types = async (s = owner) => (await t.get('/roles', s)).body.items as RoleType[];
  const typeOf = async (c: string) => (await types()).find((x) => x.code === c || x.name === c)!;
  const createType = async (name: string, rights: string[], s = owner) => {
    const r = await t.post('/roles', s, { name, rights });
    expect(r.status).toBe(201);
    return (r.body.items as RoleType[]).find((x) => x.name === name)!;
  };
  const assign = (s: Session, m: Member, body: object) => t.put(`/roles/employees/${m.employeeId}`, s, { roles: [], ...body });
  const setActive = (s: Session, id: string, active: boolean) => t.put(`/roles/${id}/active`, s, { active });
  const inbox = async (s: Session) => (await t.get('/notifications', s)).body.items as { kind: string; person: Person | null; data: object; roleNames: string[] }[];
  const audits = async (prefix: string) => (await asOwner<{ action: string; resource_id: string }>(
    'select action, resource_id from audit.audit_log where company_id = $1 and action like $2 order by id', [owner.ctx.companyId, `${prefix}%`]));

  describe('groupes', () => {
    it('le chef d\'équipe voit et valide les personnes de ses groupes, et elles seules', async () => {
      const other = await t.addMember(owner, 'employee');
      const outside = await t.addMember(owner, 'employee');
      expect(await permissions(chief)).not.toContain('attendance.approve');
      await t.addGroup(owner, [kossi.employeeId], [chief.employeeId], 'Atelier');
      await t.addGroup(owner, [other.employeeId], [chief.employeeId], 'Chantier');
      expect(await permissions(chief)).toEqual(expect.arrayContaining(['attendance.approve', 'leave.review']));
      expect(await seen(chief)).toEqual([chief.employeeId, kossi.employeeId, other.employeeId].sort());
      expect((await confirm(chief, await declare(kossi))).status).toBe(200);
      expect((await confirm(chief, await declare(other))).status).toBe(200);
      expect((await confirm(chief, await declare(outside))).status).toBe(404);
      expect((await t.get(`/employees/${kossi.employeeId}`, owner)).body.groups)
        .toMatchObject([{ name: 'Atelier', leaders: [{ id: chief.employeeId, firstName: 'Kossi' }] }]);
    });

    it('plusieurs chefs d\'équipe : tous sont prévenus, le premier qui valide suffit', async () => {
      const second = await t.addMember(owner, 'employee');
      const third = await t.addMember(owner, 'employee');
      await t.addGroup(owner, [kossi.employeeId], [chief.employeeId, second.employeeId]);
      await t.addGroup(owner, [kossi.employeeId], [third.employeeId]);
      const id = await declare(kossi);
      for (const s of [chief, second, third]) expect((await inbox(s)).map((n) => n.kind)).toEqual(['hours.to_review', 'team.member_assigned']);
      expect((await inbox(owner)).map((n) => n.kind)).toEqual([]);
      expect((await confirm(second, id)).status).toBe(200);
      expect(code(await confirm(chief, id))).toEqual([409, 'time_entry_not_editable']);
    });

    it('un chef d\'équipe membre de son groupe ne valide pas ses propres heures ; un autre s\'en charge', async () => {
      const second = await t.addMember(owner, 'employee');
      await t.addGroup(owner, [kossi.employeeId, chief.employeeId], [chief.employeeId, second.employeeId]);
      const own = await declare(chief);
      expect(code(await confirm(chief, own))).toEqual([403, 'self_review_forbidden']);
      expect((await inbox(second)).map((n) => n.kind)).toContain('hours.to_review');
      expect((await inbox(chief)).map((n) => n.kind)).not.toContain('hours.to_review');
      expect((await confirm(second, own)).status).toBe(200);
    });

    it('modifier : les droits suivent, l\'historique reste', async () => {
      const second = await t.addMember(owner, 'employee');
      const id = await t.addGroup(owner, [kossi.employeeId], [chief.employeeId], 'Atelier');
      const save = (body: object) => t.put(`/groups/${id}`, owner, { name: 'Atelier', memberIds: [kossi.employeeId], leaderIds: [chief.employeeId], ...body });
      const r = await save({ name: ' Atelier bois ', memberIds: [second.employeeId], leaderIds: [kossi.employeeId] });
      expect(r.status).toBe(200);
      const [g] = r.body.items as Group[];
      expect([g.id, g.name, ids(g.members), ids(g.leaders)]).toEqual([id, 'Atelier bois', [second.employeeId], [kossi.employeeId]]);
      expect(await permissions(chief)).not.toContain('attendance.approve');
      expect(await seen(kossi)).toEqual([kossi.employeeId, second.employeeId].sort());
      expect((await save({ name: 'Atelier bois', memberIds: [second.employeeId], leaderIds: [kossi.employeeId] })).status).toBe(200); // rien ne change
      expect((await audits('group.')).map((a) => [a.action, a.resource_id])).toEqual([
        ['group.created', id], ['group.leader_added', chief.employeeId],
        ['group.leader_added', kossi.employeeId], ['group.leader_removed', chief.employeeId], ['group.changed', id]]);
      expect(await asOwner('select 1 from org.team_member where team_id = $1', [id])).toHaveLength(2);
      for (const table of ['org.team', 'org.team_member', 'org.reporting_line']) {
        await expect(t.db.withContext(owner.ctx, (trx) => sql`delete from ${sql.table(table)}`.execute(trx))).rejects.toMatchObject({ code: '42501' });
      }
    });

    it('fermer un groupe arrête les droits donnés sur lui, et libère son nom', async () => {
      const id = await t.addGroup(owner, [kossi.employeeId], [chief.employeeId], 'Atelier');
      const type = await createType('Contrôleur', ['hours']);
      const second = await t.addMember(owner, 'employee');
      expect((await assign(owner, second, { groupRoles: [{ code: type.code, groupIds: [id] }] })).status).toBe(200);
      const r = await t.post(`/groups/${id}/archive`, owner);
      expect([r.status, r.body.items]).toEqual([200, []]);
      for (const s of [chief, second]) expect(await permissions(s)).not.toContain('attendance.approve');
      expect((await t.get(`/employees/${kossi.employeeId}`, owner)).body.groups).toEqual([]);
      expect((await t.post(`/groups/${id}/archive`, owner)).status).toBe(404);
      await t.addGroup(owner, [kossi.employeeId], [], 'Atelier');
    });

    it('sans chef d\'équipe, les RH et le propriétaire sont prévenus', async () => {
      const hr = await t.addMember(owner, 'hr_manager');
      await t.addGroup(owner, [kossi.employeeId]);
      await declare(kossi);
      for (const s of [hr, owner]) expect((await inbox(s)).map((n) => n.kind)).toEqual(['hours.to_review']);
      expect(await inbox(kossi)).toEqual([]);
    });

    it('refuse un groupe vide, un nom pris, une personne inconnue, partie ou sans compte pour diriger', async () => {
      await t.addGroup(owner, [kossi.employeeId], [], 'Atelier');
      const create = (body: object) => t.post('/groups', owner, { name: 'Chantier', memberIds: [kossi.employeeId], leaderIds: [], ...body });
      expect(code(await create({ name: 'ATELIER' }))).toEqual([409, 'group_name_taken']);
      for (const bad of [{ memberIds: [] }, { name: '  ' }, { name: 'x'.repeat(61) }, { memberIds: ['x'] }, { memberIds: [kossi.employeeId, kossi.employeeId] }, { leaderIds: undefined }])
        expect(code(await create(bad))).toEqual([400, 'validation_error']);
      const left = await t.addEmployee(owner, { status: 'archived' });
      expect(field(await create({ memberIds: [left] }))).toEqual({ field: 'memberIds', rules: ['exists'] });
      expect(field(await create({ leaderIds: [randomUUID()] }))).toEqual({ field: 'leaderIds', rules: ['exists'] });
      expect(code(await create({ leaderIds: [await t.addEmployee(owner)] }))).toEqual([409, 'leader_without_account']);
      expect(await groups()).toHaveLength(1); // rien n'est créé à moitié
    });

    it('archiver une personne la sort de ses groupes et arrête ses responsabilités, même après réintégration', async () => {
      const id = await t.addGroup(owner, [kossi.employeeId, chief.employeeId], [chief.employeeId]);
      expect((await t.post(`/employees/${chief.employeeId}/archive`, owner)).status).toBe(200);
      const after = async () => { const g = (await groups()).find((x) => x.id === id)!; return [ids(g.members), ids(g.leaders)]; };
      expect(await after()).toEqual([[kossi.employeeId], []]);
      await t.post(`/employees/${chief.employeeId}/restore`, owner);
      expect(await after()).toEqual([[kossi.employeeId], []]);
    });

    it('réservé à l\'organisation ; on ne se donne pas un droit que l\'on n\'a pas', async () => {
      const id = await t.addGroup(owner, [kossi.employeeId], [chief.employeeId]);
      const body = { name: 'Autre', memberIds: [kossi.employeeId], leaderIds: [] };
      for (const s of [kossi, chief]) {
        expect((await t.get('/groups', s)).status).toBe(403);
        expect((await t.post('/groups', s, body)).status).toBe(403);
        expect((await t.put(`/groups/${id}`, s, body)).status).toBe(403);
        expect((await t.post(`/groups/${id}/archive`, s)).status).toBe(403);
      }
      const admin = await t.addMember(owner, 'company_admin'); // ne valide pas les heures
      expect(code(await t.post('/groups', admin, { ...body, leaderIds: [admin.employeeId] }))).toEqual([403, 'permission_denied']);
      const led = await t.addGroup(owner, [kossi.employeeId], [admin.employeeId]);
      const wider = { name: 'Élargi', memberIds: [kossi.employeeId, chief.employeeId], leaderIds: [admin.employeeId] };
      expect(code(await t.put(`/groups/${led}`, admin, wider))).toEqual([403, 'permission_denied']);
      expect((await t.post('/groups', admin, { ...body, leaderIds: [chief.employeeId] })).status).toBe(201); // un autre, oui
      const hr = await t.addMember(owner, 'hr_manager');
      expect((await t.post('/groups', hr, { ...body, name: 'RH', leaderIds: [hr.employeeId] })).status).toBe(201);
    });

    it('un droit d\'organisation limité à un département ne suffit pas', async () => {
      const local = await t.addMember(owner, 'hr_manager', { type: 'department', id: await t.addDepartment(owner, 'Bois') });
      expect((await t.get('/groups', local)).status).toBe(403);
      expect((await t.post('/groups', local, { name: 'X', memberIds: [kossi.employeeId], leaderIds: [] })).status).toBe(403);
    });

    it('rien ne passe d\'une entreprise à l\'autre', async () => {
      const id = await t.addGroup(owner, [kossi.employeeId], [chief.employeeId]);
      const elsewhere = await t.registerCompany();
      const stranger = await t.addMember(elsewhere, 'employee');
      expect(await groups(elsewhere)).toEqual([]);
      const body = { name: 'X', memberIds: [stranger.employeeId], leaderIds: [] };
      expect((await t.put(`/groups/${id}`, elsewhere, body)).status).toBe(404);
      expect((await t.post(`/groups/${id}/archive`, elsewhere)).status).toBe(404);
      expect(field(await t.post('/groups', elsewhere, { ...body, memberIds: [kossi.employeeId] }))).toEqual({ field: 'memberIds', rules: ['exists'] });
      expect(field(await assign(elsewhere, stranger, { groupRoles: [{ code: 'team_leader', groupIds: [id] }] }))).toEqual({ field: 'groupRoles', rules: ['exists'] });
      await expect(asOwner(`insert into iam.role_assignment (company_id, membership_id, role_id, scope_type, scope_id)
        select $1, $2, id, 'team', $3 from iam.role where is_system and code = 'team_leader'`, [elsewhere.ctx.companyId, stranger.ctx.membershipId, id]))
        .rejects.toMatchObject({ code: 'JB013' });
    });

    it('prévient une fois chacun ; un nom seulement s\'il n\'y en a qu\'un', async () => {
      const second = await t.addMember(owner, 'employee');
      await t.addGroup(owner, [kossi.employeeId, second.employeeId], [chief.employeeId]);
      expect(await inbox(kossi)).toMatchObject([{ kind: 'team.manager_changed', person: { id: chief.employeeId } }]);
      expect(await inbox(chief)).toMatchObject([{ kind: 'team.member_assigned', person: null }]);
    });
  });

  describe('types de responsabilité', () => {
    it('ceux de Jobely d\'abord, dans la langue du lecteur', async () => {
      expect((await types()).map((x) => [x.code, x.name, x.extent, x.builtIn, x.active])).toEqual([
        ['team_leader', 'Chef d\'équipe', 'groups', true, true], ['hr_manager', 'Responsable RH', 'company', true, true],
        ['payroll_manager', 'Responsable paie', 'company', true, true], ['finance_manager', 'Responsable finance', 'company', true, true]]);
      const type = await createType('Référent', ['leave']);
      const en = (await t.get('/roles', owner).set('Accept-Language', 'en')).body.items as RoleType[];
      expect(en.map((x) => x.name)).toEqual(['Team leader', 'HR manager', 'Payroll manager', 'Finance manager', 'Référent']);
      expect(type).toMatchObject({ builtIn: false, active: true, rights: ['leave'], extent: 'any', holders: [] });
    });

    it('un type créé donne les droits cochés, sur un groupe ou sur toute l\'entreprise, et rien d\'autre', async () => {
      const other = await t.addMember(owner, 'employee');
      const id = await t.addGroup(owner, [kossi.employeeId], [], 'Atelier');
      const type = await createType('Contrôleur', ['hours']);
      const r = await assign(owner, chief, { groupRoles: [{ code: type.code, groupIds: [id] }] });
      expect((r.body.items as RoleType[]).find((x) => x.id === type.id)!.holders).toMatchObject([{ id: chief.employeeId, groups: [{ id, name: 'Atelier' }] }]);
      const mine = await permissions(chief);
      expect(mine).toContain('attendance.approve');
      for (const p of ['leave.review', 'employees.create', 'projects.manage', 'payroll.estimate.view']) expect(mine).not.toContain(p);
      const [a, b] = [await declare(kossi), await declare(other)];
      expect((await inbox(chief)).map((n) => n.kind)).toEqual(['hours.to_review', 'team.role_granted']); // seulement Kossi
      expect((await confirm(chief, a)).status).toBe(200);
      expect((await confirm(chief, b)).status).toBe(404);
      expect((await assign(owner, chief, { roles: [type.code] })).status).toBe(200); // toute l'entreprise remplace le groupe
      expect((await typeOf(type.code)).holders).toMatchObject([{ id: chief.employeeId, groups: [] }]);
      expect((await confirm(chief, b)).status).toBe(200);
    });

    it('jamais un droit sur les salaires, la paie, l\'abonnement ou les responsabilités', async () => {
      for (const right of ['payroll.validate', 'compensation.configure', 'payroll', 'roles.assign'])
        expect(code(await t.post('/roles', owner, { name: 'X', rights: [right] }))).toEqual([400, 'validation_error']);
      const type = await createType('Référent', ['leave']);
      for (const p of ['payroll.estimate.view', 'compensation.configure', 'roles.assign', 'subscriptions.manage', 'employees.private.view', 'attendance.close_period']) {
        await expect(t.db.withContext(owner.ctx, (trx) => sql`insert into iam.role_permission (role_id, permission_code) values (${type.id}, ${p})`.execute(trx)))
          .rejects.toMatchObject({ code: 'JB012' });
      }
      const [hr] = await asOwner<{ id: string }>("select id from iam.role where is_system and code = 'hr_manager'");
      await expect(t.db.withContext(owner.ctx, (trx) => sql`insert into iam.role_permission (role_id, permission_code) values (${hr.id}, 'payroll.validate')`.execute(trx)))
        .rejects.toMatchObject({ code: '42501' });
    });

    it('inviter comprend voir les fiches ; inviter et gérer les activités valent pour toute l\'entreprise', async () => {
      const id = await t.addGroup(owner, [kossi.employeeId]);
      const type = await createType('Accueil', ['invite', 'activities']);
      expect(type).toMatchObject({ rights: ['employees', 'activities', 'invite'], extent: 'company' });
      expect(code(await assign(owner, chief, { groupRoles: [{ code: type.code, groupIds: [id] }] }))).toEqual([409, 'right_needs_whole_company']);
      expect((await assign(owner, chief, { roles: [type.code] })).status).toBe(200);
      expect((await t.post('/employees', chief, { firstName: 'Ama', lastName: 'Doe' })).status).toBe(201);
      expect((await t.post('/work-categories', chief, { name: 'Livraison' })).status).toBe(201);
      const local = await createType('Relais', ['hours']);
      await assign(owner, kossi, { groupRoles: [{ code: local.code, groupIds: [id] }] });
      expect(code(await t.put(`/roles/${local.id}`, owner, { name: 'Relais', rights: ['hours', 'invite'] }))).toEqual([409, 'right_needs_whole_company']);
      expect((await typeOf('Relais')).rights).toEqual(['hours']);
    });

    it('modifier les droits agit aussitôt sur ceux qui le portent', async () => {
      const type = await createType('Référent', ['leave']);
      await assign(owner, chief, { roles: [type.code] });
      const r = await t.put(`/roles/${type.id}`, owner, { name: 'Pointeur', rights: ['hours', 'employees'] });
      expect((r.body.items as RoleType[]).find((x) => x.id === type.id)).toMatchObject({ code: type.code, name: 'Pointeur', rights: ['hours', 'employees'] });
      const mine = await permissions(chief);
      expect(mine).toContain('attendance.approve');
      expect(mine).not.toContain('leave.review');
      expect((await audits('roles.')).map((a) => a.action)).toEqual(['roles.type_created', 'roles.changed', 'roles.type_changed']);
    });

    it('désactiver suspend les droits, réactiver les rend ; le propriétaire garde les siens', async () => {
      await t.addGroup(owner, [kossi.employeeId], [chief.employeeId]);
      const leader = await typeOf('team_leader');
      expect(leader.holders).toMatchObject([{ id: chief.employeeId }]);
      expect((await setActive(owner, leader.id, false)).status).toBe(200);
      expect((await setActive(owner, leader.id, false)).status).toBe(200); // déjà fait
      expect(await typeOf('team_leader')).toMatchObject({ active: false, holders: [{ id: chief.employeeId }] });
      expect((await t.get('/groups', owner)).body.leadersActive).toBe(false);
      expect(await permissions(chief)).not.toContain('attendance.approve');
      const id = await declare(kossi);
      expect((await confirm(chief, id)).status).toBe(403);
      expect((await inbox(owner)).map((n) => n.kind)).toEqual(['hours.to_review']); // plus de chef d'équipe : le propriétaire est prévenu
      expect(await permissions(owner)).toContain('attendance.approve');
      expect((await setActive(owner, leader.id, true)).status).toBe(200);
      expect((await confirm(chief, id)).status).toBe(200);
      expect((await audits('roles.type_')).map((a) => a.action)).toEqual(['roles.type_disabled', 'roles.type_enabled']);
    });

    it('désactiver chez l\'un ne change rien chez l\'autre', async () => {
      const elsewhere = await t.registerCompany();
      const hr = await t.addMember(elsewhere, 'hr_manager');
      const mine = await t.addMember(owner, 'hr_manager');
      const own = await createType('Référent', ['leave']);
      expect((await setActive(owner, (await typeOf('hr_manager')).id, false)).status).toBe(200);
      expect(await permissions(mine)).not.toContain('leave.review');
      expect(await permissions(hr)).toContain('leave.review');
      expect((await types(elsewhere)).map((x) => [x.name, x.active])).not.toContainEqual(['Référent', true]);
      expect((await setActive(elsewhere, own.id, false)).status).toBe(404);
      expect((await t.put(`/roles/${own.id}`, elsewhere, { name: 'Pris', rights: ['hours'] })).status).toBe(404);
      const stranger = await t.addMember(elsewhere, 'employee');
      expect(field(await assign(elsewhere, stranger, { roles: [own.code] }))).toEqual({ field: 'roles', rules: ['exists'] });
    });

    it('un type désactivé ne se confie plus ; qui le porte déjà peut le garder', async () => {
      const type = await createType('Référent', ['leave']);
      await assign(owner, chief, { roles: [type.code] });
      await setActive(owner, type.id, false);
      expect(code(await assign(owner, kossi, { roles: [type.code] }))).toEqual([409, 'responsibility_disabled']);
      expect((await assign(owner, chief, { roles: [type.code, 'hr_manager'] })).status).toBe(200);
      expect((await typeOf(type.code)).holders).toHaveLength(1);
    });

    it('propriétaire, administrateur et collaborateur ne se désactivent ni ne se modifient', async () => {
      for (const c of ['company_owner', 'company_admin', 'employee']) {
        const [role] = await asOwner<{ id: string }>('select id from iam.role where is_system and code = $1', [c]);
        expect((await setActive(owner, role.id, false)).status).toBe(404);
        await expect(t.db.withContext(owner.ctx, (trx) => sql`insert into iam.disabled_role (company_id, role_id) values (${owner.ctx.companyId}, ${role.id})`.execute(trx)))
          .rejects.toMatchObject({ code: 'JB010' });
      }
      expect((await t.put(`/roles/${(await typeOf('hr_manager')).id}`, owner, { name: 'X', rights: ['hours'] })).status).toBe(404);
    });

    it('deux types ne portent jamais le même nom, quelle que soit la langue', async () => {
      await createType('Référent', ['leave']);
      for (const name of ['référent', 'Chef d\'équipe', 'team leader', 'Propriétaire'])
        expect(code(await t.post('/roles', owner, { name, rights: ['hours'] }))).toEqual([409, 'responsibility_name_taken']);
      for (const bad of [{ name: ' ' }, { name: 'x'.repeat(61) }, { rights: [] }, { rights: ['hours', 'hours'] }])
        expect(code(await t.post('/roles', owner, { name: 'Autre', rights: ['hours'], ...bad }))).toEqual([400, 'validation_error']);
    });

    it('créer et désactiver exigent roles.manage ; on ne donne pas un droit que l\'on n\'a pas', async () => {
      const type = await createType('Contrôleur', ['hours']);
      const hr = await t.addMember(owner, 'hr_manager');
      for (const s of [kossi, chief, hr]) {
        expect((await t.post('/roles', s, { name: 'X', rights: ['hours'] })).status).toBe(403);
        expect((await t.put(`/roles/${type.id}`, s, { name: 'X', rights: ['hours'] })).status).toBe(403);
        expect((await setActive(s, type.id, false)).status).toBe(403);
      }
      const admin = await t.addMember(owner, 'company_admin'); // ne valide ni heures ni absences
      expect(code(await t.post('/roles', admin, { name: 'X', rights: ['hours'] }))).toEqual([403, 'permission_denied']);
      expect(code(await assign(admin, kossi, { roles: [type.code] }))).toEqual([403, 'permission_denied']);
      expect(code(await setActive(admin, type.id, false))).toEqual([403, 'permission_denied']);
      expect(code(await t.put(`/roles/${type.id}`, admin, { name: 'X', rights: ['employees'] }))).toEqual([403, 'permission_denied']);
      const own = await createType('Accueil', ['invite'], admin);
      expect(code(await t.put(`/roles/${own.id}`, admin, { name: 'Accueil', rights: ['invite', 'leave'] }))).toEqual([403, 'permission_denied']);
      expect((await typeOf('Accueil')).rights).toEqual(['employees', 'invite']);
      expect((await assign(admin, kossi, { roles: [own.code] })).status).toBe(200);
      expect(code(await assign(admin, admin, { roles: [own.code] }))).toEqual([403, 'permission_denied']);
    });

    it('attribuer : groupes inchangés si absents, chef d\'équipe seulement sur des groupes', async () => {
      const id = await t.addGroup(owner, [kossi.employeeId]);
      expect((await assign(owner, chief, { groupRoles: [{ code: 'team_leader', groupIds: [id] }] })).status).toBe(200);
      expect(ids((await groups())[0].leaders)).toEqual([chief.employeeId]);
      expect(await inbox(kossi)).toMatchObject([{ kind: 'team.manager_changed', person: { id: chief.employeeId } }]);
      expect((await assign(owner, chief, { roles: ['hr_manager'] })).status).toBe(200);
      expect(ids((await groups())[0].leaders)).toEqual([chief.employeeId]);
      expect((await assign(owner, chief, { groupRoles: [] })).status).toBe(200);
      expect((await groups())[0].leaders).toEqual([]);
      expect(await permissions(chief)).not.toContain('attendance.approve');
      const type = await createType('Référent', ['leave']);
      for (const bad of [
        { roles: ['team_leader'] }, { groupRoles: [{ code: 'hr_manager', groupIds: [id] }] }, { groupRoles: [{ code: type.code, groupIds: [] }] },
        { groupRoles: [{ code: type.code, groupIds: [randomUUID()] }] }, { roles: [type.code], groupRoles: [{ code: type.code, groupIds: [id] }] },
        { roles: [`c_${'0'.repeat(32)}`] }]) expect(code(await assign(owner, chief, bad))).toEqual([400, 'validation_error']);
    });

    it('une responsabilité confiée est annoncée par son nom, dans la langue du lecteur', async () => {
      const type = await createType('Référent', ['leave']);
      await assign(owner, chief, { roles: ['hr_manager', type.code] });
      expect((await inbox(chief))[0]).toMatchObject({ kind: 'team.role_granted', data: { roles: ['hr_manager', type.code] }, roleNames: ['Responsable RH', 'Référent'] });
      const en = (await t.get('/notifications', chief).set('Accept-Language', 'en')).body.items[0];
      expect(en.roleNames).toEqual(['HR manager', 'Référent']);
    });
  });
});
