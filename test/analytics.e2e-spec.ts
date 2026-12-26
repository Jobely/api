import { asOwner, createTestApp, Session, TestApp } from './helpers';

type Member = Session & { employeeId: string };
interface PersonRow { id: string; lastName: string; minutes: number | null; pendingMinutes: number | null; minutesByMonth: number[] | null; daysByMonth: number[] | null; days: number | null }

// Le propriétaire saisit pour les autres : le dernier jour du mois précédent date toujours de 31 jours au plus.
const now = new Date();
const lastDay = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 0)).toISOString().slice(0, 10);
const month = lastDay.slice(0, 7);
const current = now.toISOString().slice(0, 7);
const HOUR = 60;

describe('Analyses', () => {
  let t: TestApp;
  let owner: Session;
  let hr: Member;
  let kossi: Member;
  beforeAll(async () => { t = await createTestApp(); });
  beforeEach(async () => {
    owner = await t.registerCompany();
    hr = await t.addMember(owner, 'hr_manager');
    kossi = await t.addMember(owner, 'employee');
  });
  afterAll(async () => { await t.app.close(); });

  const see = (s: Session, query = '', from = month, to = current) => t.get(`/analytics?from=${from}&to=${to}${query}`, s);
  const download = (s: Session, query = '', from = month, to = current) => t.get(`/analytics/export?from=${from}&to=${to}${query}`, s);
  const code = (r: { status: number; body: { code?: string } }) => [r.status, r.body.code];
  const row = (body: { people: PersonRow[] }, id: string) => body.people.find((p) => p.id === id);
  const include = (key: string, value: boolean) => asOwner(
    'insert into billing.entitlement_override (company_id, key, value, reason, created_by) values ($1, $2, $3::jsonb, \'test\', \'test\')', [owner.ctx.companyId, key, String(value)]);
  const category = async (name: string): Promise<string> => {
    await t.post('/work-categories', owner, { name });
    return (await asOwner<{ id: string }>('select id from worktime.work_category where company_id = $1 and name = $2', [owner.ctx.companyId, name]))[0].id;
  };
  const declare = async (s: Session, body: object = {}): Promise<string> => {
    const r = await t.declareHours(s, { date: lastDay, start: '08:00', end: '12:00', ...body });
    expect(r.status).toBe(201);
    return r.body.id;
  };
  const confirmed = async (s: Session, body: object = {}) => {
    const id = await declare(s, body);
    expect((await t.post(`/time-entries/${id}/confirm`, owner, { version: 1 })).status).toBe(200);
    return id;
  };
  /** Absence accordée, écrite directement : les règles de demande sont vérifiées ailleurs. */
  const absent = async (employeeId: string, from: string, to: string, days: number, type = 'Congé payé') => asOwner(`
    insert into absence.leave_request (company_id, employee_id, leave_type_id, starts_on, ends_on, quantity, status, created_by_membership_id)
    select $1, $2, id, $3::date, $4::date, $5, 'approved', $6 from absence.leave_type where company_id = $1 and name = $7`,
  [owner.ctx.companyId, employeeId, from, to, days, owner.ctx.membershipId, type]);

  it('additionne les heures validées et à confirmer, sans les annulées', async () => {
    await confirmed(kossi);
    await declare(kossi, { start: '13:00', end: '15:00' });
    const cancelled = await declare(kossi, { start: '16:00', end: '18:00' });
    expect((await t.post(`/time-entries/${cancelled}/cancel`, kossi, { version: 1, reason: 'Erreur' })).status).toBe(200);
    const gone = await t.addEmployee(owner, { lastName: 'Parti', status: 'archived' });
    const idle = await t.addEmployee(owner, { lastName: 'Adjei' });

    const r = await see(hr);
    expect(r.status).toBe(200);
    expect(r.body.months).toEqual([
      { month, minutes: 4 * HOUR, pendingMinutes: 2 * HOUR, people: 1, days: 0 },
      { month: current, minutes: 0, pendingMinutes: 0, people: 0, days: 0 },
    ]);
    expect(row(r.body, kossi.employeeId)).toEqual({
      id: kossi.employeeId, firstName: 'Kossi', lastName: 'Mensah', isActive: true, minutes: 4 * HOUR, pendingMinutes: 2 * HOUR, minutesByMonth: [4 * HOUR, 0], days: 0, daysByMonth: [0, 0],
    });
    expect(row(r.body, idle)).toMatchObject({ minutes: 0 }); // un oubli se voit
    expect(row(r.body, gone)).toBeUndefined();
    expect(r.body.wholeCompany).toBe(true);
    const names = r.body.people.map((p: PersonRow) => p.lastName);
    expect(names).toEqual([...names].sort());
    const weekday = (new Date(lastDay).getUTCDay() + 6) % 7;
    expect(r.body.weekdays).toEqual(Array.from({ length: 7 }, (_, i) => (i === weekday ? 4 * HOUR : 0)));
  });

  it('activités : une déclaration compte en entier dans chacune, et le filtre ne touche que les heures', async () => {
    const [site, office] = [await category('Chantier'), await category('Bureau')];
    await confirmed(kossi, { categoryIds: [site, office] });
    await confirmed(kossi, { start: '13:00', end: '15:00', categoryIds: [site] });
    await declare(kossi, { start: '16:00', end: '18:00', categoryIds: [office] });
    await absent(kossi.employeeId, lastDay, lastDay, 1);

    const all = (await see(hr)).body;
    expect(all.activities).toEqual([
      { id: site, name: 'Chantier', minutes: 6 * HOUR, entries: 2 }, { id: office, name: 'Bureau', minutes: 4 * HOUR, entries: 1 }]);
    expect(all.months[0].minutes).toBe(6 * HOUR); // la somme des activités peut dépasser ce total
    expect(all.filters.activities.map((a: { name: string }) => a.name)).toEqual(expect.arrayContaining(['Bureau', 'Chantier']));

    const only = (await see(hr, `&categoryId=${office}`)).body;
    expect(only.months[0]).toMatchObject({ minutes: 4 * HOUR, pendingMinutes: 2 * HOUR, days: 1 });
  });

  it('groupes : composition actuelle, une personne compte dans chacun des siens', async () => {
    const paul = await t.addEmployee(owner, { firstName: 'Paul', lastName: 'Adjei' });
    const north = await t.addGroup(owner, [kossi.employeeId, paul], [], 'Nord');
    const south = await t.addGroup(owner, [kossi.employeeId], [], 'Sud');
    await confirmed(kossi);
    await absent(paul, lastDay, lastDay, 1);

    const all = (await see(hr)).body;
    expect(all.groups).toEqual([{ id: north, name: 'Nord', people: 2, minutes: 4 * HOUR, days: 1 }, { id: south, name: 'Sud', people: 1, minutes: 4 * HOUR, days: 0 }]);
    const one = (await see(hr, `&groupId=${south}`)).body;
    expect(one.people.map((p: PersonRow) => p.id)).toEqual([kossi.employeeId]);
    expect(one.groups).toEqual([]);
    expect(one.filters.groups).toHaveLength(2);
  });

  it('absences : seulement les jours de chaque mois, jusqu\'au départ', async () => {
    const first = `${current}-01`;
    const start = new Date(Date.parse(lastDay) - 6 * 86_400_000).toISOString().slice(0, 10);
    const stop = new Date(Date.parse(first) + 6 * 86_400_000).toISOString().slice(0, 10);
    const count = async (from: string, to: string) => (await asOwner<{ n: number }>(
      'select absence.count_days($1, $2::date, $3::date, false, false)::float8 as n', [owner.ctx.companyId, from, to]))[0].n;
    await absent(kossi.employeeId, start, stop, await count(start, stop));
    const r = (await see(hr)).body;
    expect(r.months.map((m: { days: number }) => m.days)).toEqual([await count(start, lastDay), await count(first, stop)]);
    expect(row(r, kossi.employeeId)).toMatchObject({ days: await count(start, stop), daysByMonth: [await count(start, lastDay), await count(first, stop)] });
    expect(r.absenceTypes).toEqual([{ name: 'Congé payé', isPaid: true, days: await count(start, stop) }]);

    await asOwner('update hr.employee set left_on = $2::date where id = $1', [kossi.employeeId, lastDay]);
    expect((await see(hr)).body.months.map((m: { days: number }) => m.days)).toEqual([await count(start, lastDay), 0]);
  });

  it('un chef d\'équipe ne voit que ses groupes, et jamais le nom d\'un type confidentiel', async () => {
    await asOwner('update absence.leave_type set is_confidential = true where company_id = $1 and name = \'Congé payé\'', [owner.ctx.companyId]);
    const paul = await t.addMember(owner, 'employee');
    const leader = await t.addLeader(owner, [kossi.employeeId]);
    const other = await t.addGroup(owner, [paul.employeeId], [], 'Autre');
    const mixed = await t.addGroup(owner, [paul.employeeId, kossi.employeeId], [], 'Mixte');
    await confirmed(kossi);
    await confirmed(paul);
    await absent(kossi.employeeId, lastDay, lastDay, 1);

    const r = (await see(leader)).body;
    expect(r.months[0]).toMatchObject({ minutes: 4 * HOUR, people: 1, days: 1 });
    expect(r.people.map((p: PersonRow) => p.id)).toEqual([kossi.employeeId]);
    expect(r.groups).toHaveLength(1); // « Mixte » contient une personne invisible : son total serait faux
    expect(r.absenceTypes).toEqual([{ name: null, isPaid: true, days: 1 }]);
    expect(r.export).toBeNull();
    expect(r.wholeCompany).toBe(false);
    for (const id of [other, mixed]) expect(code(await see(leader, `&groupId=${id}`))).toEqual([404, 'not_found']);
    expect((await see(hr)).body.absenceTypes[0].name).toBe('Congé payé');
    expect(code(await download(leader))).toEqual([403, 'permission_denied']);
  });

  it('refuse un collaborateur, et masque la partie dont le droit ou le module manque', async () => {
    expect(code(await see(kossi))).toEqual([403, 'permission_denied']);
    expect(code(await download(kossi))).toEqual([403, 'permission_denied']);
    await confirmed(kossi);
    await include('module.leave', false);
    const r = (await see(hr)).body;
    expect(r.months[0]).toMatchObject({ minutes: 4 * HOUR, days: null });
    expect(r.absenceTypes).toBeNull();
    expect(row(r, kossi.employeeId)!.days).toBeNull();
  });

  it('ne mélange jamais deux entreprises', async () => {
    const group = await t.addGroup(owner, [kossi.employeeId]);
    const site = await category('Chantier');
    await confirmed(kossi);
    const stranger = await t.registerCompany();
    const r = (await see(stranger)).body;
    expect(r.months[0].minutes).toBe(0);
    expect(r.groups).toEqual([]);
    expect(r.people.map((p: PersonRow) => p.id)).not.toContain(kossi.employeeId);
    expect(code(await see(stranger, `&groupId=${group}`))).toEqual([404, 'not_found']);
    expect(code(await see(stranger, `&categoryId=${site}`))).toEqual([404, 'not_found']);
  });

  it('refuse une période mal écrite, à l\'envers ou de plus de 12 mois', async () => {
    for (const [from, to] of [['2026-13', '2026-12'], ['x', '2026-12'], ['2026-06', '2026-05'], ['2025-01', '2026-01']]) {
      expect(code(await see(hr, '', from, to))).toEqual([400, 'validation_error']);
    }
    expect((await see(hr, '', '2025-02', '2026-01')).body.months).toHaveLength(12);
    expect((await see(hr, '&groupId=x')).status).toBe(400);
  });

  describe('export', () => {
    it('suit la formule, puis contient une ligne par personne et par mois', async () => {
      await include('module.reports', false);
      expect((await see(hr)).body.export).toBe('not_in_plan');
      expect(code(await download(hr))).toEqual([403, 'module_not_included']);

      await asOwner('delete from billing.entitlement_override where company_id = $1', [owner.ctx.companyId]);
      await include('module.reports', true);
      expect((await see(hr)).body.export).toBe('available');
      expect(code(await download(hr))).toEqual([409, 'nothing_to_export']);

      const id = await t.addEmployee(owner, { firstName: '=cmd()', lastName: 'Lawson', number: 'M-7' });
      await confirmed(owner, { employeeId: id, reason: 'Pas de téléphone', end: '12:30' });
      await absent(kossi.employeeId, lastDay, lastDay, 0.5);
      const r = await download(hr);
      expect(r.status).toBe(200);
      expect(r.headers['cache-control']).toBe('no-store');
      expect(r.headers['content-disposition']).toBe(`attachment; filename="heures-et-absences-${month}-${current}.csv"`);
      expect(r.text.replace('\ufeff', '').trim().split('\r\n')).toEqual([
        'Mois;Matricule;Nom;Prénom;Heures validées;Heures à confirmer;Jours d\'absence',
        `${month};M-7;Lawson;'=cmd();4,50;0,00;0`,
        `${month};;Mensah;Kossi;0,00;0,00;0,5`,
      ]);
      expect((await download(hr, '&lang=en')).text).toContain('4.50,0.00,0');

      const audits = await asOwner<{ details: object }>('select details from audit.audit_log where company_id = $1 and action = \'reports.exported\' order by id', [owner.ctx.companyId]);
      expect(audits).toHaveLength(2);
      expect(audits[0].details).toEqual({ from: month, to: current, rows: 2, groupId: null, categoryId: null });
      const journal = (await t.get('/audit?category=hours', owner)).body.items;
      expect(journal.filter((e: { action: string }) => e.action === 'reports.exported')).toHaveLength(2);
    });

    it('exporter ne donne pas le droit de lire', async () => {
      await include('module.reports', true);
      await confirmed(kossi);
      const finance = await t.addMember(owner, 'finance_manager');
      expect(code(await download(finance))).toEqual([403, 'permission_denied']);
    });
  });
});
