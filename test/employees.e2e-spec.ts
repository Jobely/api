import { createTestApp, Session, TestApp } from './helpers';
import { sql } from 'kysely';

describe('Employés : liste et fiche', () => {
  let t: TestApp;
  let owner: Session;
  beforeAll(async () => { t = await createTestApp(); });
  beforeEach(async () => { owner = await t.registerCompany(); });
  afterAll(async () => { await t.app.close(); });

  const names = async (s: Session, query = '') => {
    const r = await t.get(`/employees${query}`, s);
    expect(r.status).toBe(200);
    return r.body.items.map((e: { firstName: string; lastName: string }) => `${e.firstName} ${e.lastName}`);
  };
  const denials = async (s: Session) => (await t.db.withContext(s.ctx, (trx) =>
    trx.selectFrom('audit.audit_log').select(['resource_id', 'actor_membership_id', 'details']).where('action', '=', 'access.denied').execute()));

  it('exige un jeton', async () => {
    expect((await t.http.get('/employees')).status).toBe(401);
    expect((await t.http.get('/employees/00000000-0000-4000-8000-000000000000')).status).toBe(401);
  });

  it('liste triée par nom, sans les archivés par défaut', async () => {
    await t.addEmployee(owner, { firstName: 'Yao', lastName: 'Zinsou' });
    await t.addEmployee(owner, { firstName: 'Ama', lastName: 'Adjei', status: 'pending' });
    await t.addEmployee(owner, { firstName: 'Ancien', lastName: 'Salarie', status: 'archived' });
    expect(await names(owner)).toEqual(['Ama Adjei', 'Amina Koffi', 'Yao Zinsou']);
    expect(await names(owner, '?status=archived')).toEqual(['Ancien Salarie']);
    expect(await names(owner, '?status=pending')).toEqual(['Ama Adjei']);
  });

  it('recherche sur plusieurs mots, l\'e-mail et le matricule ; % et _ sont littéraux', async () => {
    await t.addEmployee(owner, { firstName: 'Kossi', lastName: 'Mensah', email: 'k.mensah@demo.test', number: 'EMP_042' });
    await t.addEmployee(owner, { firstName: 'Kossi', lastName: 'Agbeko', number: 'EMPX043' });
    expect(await names(owner, '?search=kossi')).toHaveLength(2);
    expect(await names(owner, `?search=${encodeURIComponent('  mensah  KOSSI ')}`)).toEqual(['Kossi Mensah']);
    expect(await names(owner, '?search=k.mensah@')).toEqual(['Kossi Mensah']);
    expect(await names(owner, '?search=EMP_0')).toEqual(['Kossi Mensah']);
    expect(await names(owner, '?search=%25')).toEqual([]);
    expect(await names(owner, `?search=${encodeURIComponent("' or 1=1 --")}`)).toEqual([]);
  });

  it('pagine sans doublon ni oubli, même avec des homonymes', async () => {
    for (let i = 0; i < 6; i++) await t.addEmployee(owner, { firstName: 'Afi', lastName: 'Lawson' });
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const r = await t.get(`/employees?limit=3${cursor ? `&cursor=${cursor}` : ''}`, owner);
      expect(r.status).toBe(200);
      seen.push(...r.body.items.map((e: { id: string }) => e.id));
      cursor = r.body.nextCursor;
      pages++;
    } while (cursor && pages < 10);
    expect(pages).toBe(3);
    expect(seen).toHaveLength(7);
    expect(new Set(seen).size).toBe(7);
  });

  it.each(['limit=0', 'limit=101', 'limit=abc', 'status=inconnu', 'cursor=abc', 'companyId=x'])('rejette ?%s (400)', async (q) => {
    const r = await t.get(`/employees?${q}`, owner);
    expect([r.status, r.body.code]).toEqual([400, 'validation_error']);
  });

  it('fiche complète, dates exactes, sans donnée privée ni salariale', async () => {
    const departmentId = await t.addDepartment(owner, 'Atelier bois');
    const id = await t.addEmployee(owner, { hiredOn: '2026-01-31', departmentId });
    await t.db.withContext(owner.ctx, (trx) => sql`
      insert into hr.employee_private (company_id, employee_id, personal_phone) values (${owner.ctx.companyId}, ${id}, '+22890000000')`.execute(trx));
    const r = await t.get(`/employees/${id}`, owner);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({
      id, firstName: 'Afi', lastName: 'Lawson', jobTitle: null, status: 'active', employeeNumber: null, workEmail: null,
      workPhone: null, hiredOn: '2026-01-31', leftOn: null, hasAccount: false, manager: null, establishment: null,
      department: { id: departmentId, name: 'Atelier bois' },
    });
  });

  it('un employé ne voit que lui-même ; la fiche d\'un collègue renvoie 404 et est auditée', async () => {
    const me = await t.addMember(owner, 'employee');
    const colleague = await t.addEmployee(owner);
    expect((await t.get('/employees', me)).body.items.map((e: { id: string }) => e.id)).toEqual([me.employeeId]);
    expect((await t.get(`/employees/${me.employeeId}`, me)).status).toBe(200);
    expect(await names(me, '?search=Lawson')).toEqual([]);

    const r = await t.get(`/employees/${colleague}`, me);
    expect([r.status, r.body.code]).toEqual([404, 'employee_not_found']);
    const missing = await t.get('/employees/00000000-0000-4000-8000-000000000000', me);
    expect(missing.body).toEqual(r.body); // indiscernable d'une fiche inexistante

    const rows = await denials(owner);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ resource_id: colleague, actor_membership_id: me.ctx.membershipId, details: { reason: 'out_of_scope' } });
  });

  it('un responsable de département ne voit que son département', async () => {
    const bois = await t.addDepartment(owner, 'Bois');
    const metal = await t.addDepartment(owner, 'Métal');
    const inside = await t.addEmployee(owner, { firstName: 'Dans', departmentId: bois });
    const outside = await t.addEmployee(owner, { firstName: 'Hors', departmentId: metal });
    const manager = await t.addMember(owner, 'department_manager', { type: 'department', id: bois });
    expect(await names(manager)).toEqual(['Dans Lawson']);
    expect((await t.get(`/employees/${inside}`, manager)).status).toBe(200);
    expect((await t.get(`/employees/${outside}`, manager)).status).toBe(404);
  });

  it('isole les entreprises : liste, fiche et curseur', async () => {
    const other = await t.registerCompany();
    const foreign = await t.addEmployee(other, { firstName: 'Secret', lastName: 'Aaa' });
    expect(await names(owner)).toEqual(['Amina Koffi']);
    expect(await names(owner, '?search=Secret')).toEqual([]);
    expect((await t.get(`/employees/${foreign}`, owner)).status).toBe(404);
    expect(await names(owner, `?cursor=${foreign}`)).toEqual([]);
  });

  it('identifiant invalide → 400 ; essai terminé → 402', async () => {
    const bad = await t.get('/employees/abc', owner);
    expect([bad.status, bad.body.code]).toEqual([400, 'validation_error']);
    await t.setSubscription(owner, 'trialing', new Date(Date.now() - 1000));
    expect((await t.get('/employees', owner)).status).toBe(402);
  });
});
