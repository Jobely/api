import { sql } from 'kysely';
import { DbService } from '../src/database/db.service';
import { asOwner, createTestApp, PASSWORD, Session, TestApp } from './helpers';

type Member = Session & { employeeId: string };
interface Version { from: string; name: string; mode: string; employee: string | null; employer: string | null; ceiling: string | null; types: string[]; excluded: { id: string }[]; by: string }
interface Item { id: string; endedFrom: string | null; neverApplied: boolean; current: Version | null; history: Version[] }
interface Line { key: string; kind: string; label?: string; amount: string; proposed: string; base?: string; percent?: number; editable: string; employee?: string; employer?: string }

const now = new Date();
const monthOf = (offset: number) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offset, 1)).toISOString().slice(0, 7);
const [before, month, current, next] = [-2, -1, 0, 1].map(monthOf);

describe('Paie, lot 3 : cotisations de l\'entreprise (e2e)', () => {
  let t: TestApp;
  let owner: Session;
  let finance: Member;
  let staff: Member;
  beforeAll(async () => { t = await createTestApp(); });
  beforeEach(async () => {
    owner = await t.registerCompany();
    staff = await t.addMember(owner, 'employee');
    finance = await t.addMember(owner, 'finance_manager');
    await t.http.put('/leave/settings').set('Authorization', `Bearer ${owner.token}`).send({ workingDays: [1, 2, 3, 4, 5, 6, 7] });
    for (const s of [owner, finance]) await t.post('/auth/confirm-password', s, { password: PASSWORD });
  });
  afterAll(async () => { await t.app.close(); });

  const code = (r: { status: number; body: { code?: string } }) => [r.status, r.body.code];
  const rules = (body: object = {}) => ({
    name: 'Caisse de retraite', mode: 'percent', employee: '4', employer: '17.5', types: ['monthly_salary'], includeBonuses: false, excluded: [], from: before, ...body });
  const create = (body: object = {}, s: Session = owner) => t.post('/payroll/contributions', s, rules(body));
  const add = async (body: object = {}, s: Session = owner): Promise<string> => {
    const r = await create(body, s);
    expect(r.status).toBe(201);
    return (r.body.items as Item[]).at(-1)!.id;
  };
  const items = async (s: Session = owner) => (await t.get('/payroll/contributions', s)).body.items as Item[];
  const salary = async (amount = '150000', id = staff.employeeId) =>
    expect((await t.post(`/payroll/compensations/${id}`, owner, { type: 'monthly_salary', amount, effectiveFrom: `${before}-01` })).status).toBe(201);
  const path = (m = month, id = staff.employeeId) => `/payroll/months/${m}/employees/${id}`;
  const sheet = async (m = month, id = staff.employeeId) => (await t.get(path(m, id), owner)).body as { lines: Line[]; total: string; employerTotal: string | null; gap: string | null };
  const months = async (m = month) => (await t.get(`/payroll/months/${m}`, owner)).body as {
    items: { employee: { id: string }; version: string; total: string }[]; contributions: { id: string | null; name: string | null; employee: string; employer: string }[] };
  const validate = async (m = month) => t.post(`/payroll/months/${m}/validate`, owner,
    { items: (await months(m)).items.map((i) => ({ employeeId: i.employee.id, version: i.version })) });

  describe('créer et changer', () => {
    it('rien n\'est fourni au départ ; pourcentage ou valeur fixe, une ou deux parts', async () => {
      expect((await t.get('/payroll/contributions', owner)).body).toEqual({ currency: 'XOF', items: [] });
      await add({ ceiling: '600000', excluded: [staff.employeeId] }, finance);
      await add({ name: 'Mutuelle (part fixe)', mode: 'fixed', employee: '2500', employer: undefined, includeBonuses: true });
      const [a, b] = await items();
      expect(a.current).toMatchObject({ from: before, name: 'Caisse de retraite', mode: 'percent', employee: '4', employer: '17.5', ceiling: '600000', types: ['monthly_salary'], excluded: [{ id: staff.employeeId }] });
      expect(b.current).toMatchObject({ mode: 'fixed', employee: '2500', employer: null, ceiling: null, excluded: [], includeBonuses: true });
      expect((await asOwner<{ details: object }>('select details from audit.audit_log where company_id = $1 and action = $2', [owner.ctx.companyId, 'payroll.contribution.created']))).toHaveLength(2);
    });

    it('un changement vaut à partir d\'un mois et garde l\'historique', async () => {
      await salary();
      const id = await add();
      const r = await t.post(`/payroll/contributions/${id}/changes`, owner, rules({ name: 'Retraite', employee: '5.125', employer: undefined, from: current }));
      expect(r.status).toBe(201);
      const [c] = r.body.items as Item[];
      expect(c.current).toMatchObject({ name: 'Retraite', employee: '5.125', employer: null });
      expect(c.history.map((v) => v.from)).toEqual([current, before]);
      expect((await sheet(month)).total).toBe('144000');
      expect((await sheet(current)).total).toBe('142312'); // 7 687,5 arrondi à 7 688
      await t.post(`/payroll/contributions/${id}/changes`, owner, rules({ employee: '50', from: next }));
      expect((await items())[0].current).toMatchObject({ employee: '5.125' }); // décidé d'avance
      expect(code(await t.post(`/payroll/contributions/${id}/changes`, owner, rules({ from: monthOf(-3) })))).toEqual([400, 'validation_error']);
    });

    it('arrêter : plus rien à partir du mois choisi, définitif ; saisie par erreur comptée pour aucun mois', async () => {
      await salary();
      const id = await add();
      expect((await t.post(`/payroll/contributions/${id}/end`, owner, { from: current })).body.items[0]).toMatchObject({ endedFrom: current, current: null, neverApplied: false });
      expect((await sheet(month)).total).toBe('144000');
      expect((await sheet(current)).total).toBe('150000');
      expect(code(await t.post(`/payroll/contributions/${id}/end`, owner, { from: next }))).toEqual([409, 'contribution_ended']);
      expect(code(await t.post(`/payroll/contributions/${id}/changes`, owner, rules()))).toEqual([409, 'contribution_ended']);
      const wrong = await add(); // le nom est de nouveau libre
      expect((await t.post(`/payroll/contributions/${wrong}/end`, owner, { from: before })).body.items[1]).toMatchObject({ neverApplied: true });
      expect((await sheet(month)).total).toBe('144000');
    });

    it('deux cotisations en cours ne portent pas le même nom', async () => {
      const id = await add();
      expect(code(await create({ name: 'CAISSE  de retraite' }))).toEqual([409, 'contribution_name_taken']);
      expect((await t.post(`/payroll/contributions/${id}/changes`, owner, rules({ employee: '6', from: current }))).status).toBe(201);
      const both = await Promise.all([create({ name: 'Taxe' }), create({ name: 'Taxe' })]);
      expect(both.map((r) => r.status).sort()).toEqual([201, 409]);
    });
  });

  describe('paie du mois', () => {
    it('retient la part du collaborateur, montre à part celle de l\'entreprise et le total à reverser', async () => {
      await salary();
      const other = await t.addEmployee(owner, { firstName: 'Paul' });
      await salary('100000', other);
      const id = await add();
      const fixed = await add({ name: 'Mutuelle', mode: 'fixed', employee: undefined, employer: '3000', excluded: [other] });
      const s = await sheet();
      expect(s).toMatchObject({ total: '144000', employerTotal: '29250' });
      expect(s.lines.slice(1)).toMatchObject([
        { key: `contrib-${id}`, amount: '-6000', base: '150000', percent: 4, editable: 'amount' }, { key: `employer-${id}`, amount: '26250', percent: 17.5 },
        { key: `employer-${fixed}`, label: 'Mutuelle', amount: '3000' }]);
      expect((await months()).contributions).toEqual([
        { id, name: 'Caisse de retraite', employee: '10000', employer: '43750' }, { id: fixed, name: 'Mutuelle', employee: '0', employer: '3000' }]);
    });

    it('une ligne se remplace puis revient au calcul', async () => {
      await salary();
      const id = await add();
      const line = `${path()}/lines/contrib-${id}`;
      const r = await t.http.put(line).set('Authorization', `Bearer ${finance.token}`).send({ amount: '0', reason: 'Exonéré ce mois' });
      expect(r.body).toMatchObject({ total: '150000' });
      expect(r.body.lines[1]).toMatchObject({ amount: '0', proposed: '-6000', overridden: true });
      expect((await t.del(line, finance)).body).toMatchObject({ total: '144000' });
    });

    it('une paie validée garde ses taux ; un écart comprend les cotisations', async () => {
      await salary();
      const id = await add();
      expect((await validate()).status).toBe(200);
      await t.post(`/payroll/contributions/${id}/changes`, owner, rules({ employee: '10', from: before }));
      expect(await sheet()).toMatchObject({ total: '144000', gap: null });
      await t.post(`/payroll/compensations/${staff.employeeId}/${(await t.get(`/payroll/compensations/${staff.employeeId}`, owner)).body.items[0].id}/changes`, owner,
        { amount: '160000', effectiveFrom: `${month}-01` });
      expect(await sheet()).toMatchObject({ total: '144000', gap: '9600' }); // 10 000 − 4 %
      const later = await sheet(current);
      expect(later.lines.at(-1)).toMatchObject({ kind: 'adjustment', amount: '9600', employee: '400', employer: '1750' });
      expect(later.total).toBe(String(160000 - 16000 + 9600));
      expect((await months(current)).contributions).toEqual([
        { id, name: 'Caisse de retraite', employee: '16000', employer: '28000' }, { id: null, name: null, employee: '400', employer: '1750' }]);
    });

    it('le collaborateur voit sa part, pas celle de l\'entreprise', async () => {
      await salary();
      await add();
      await validate();
      const own = (await t.get(`/payroll/mine/${month}`, staff)).body as { total: string; lines: Line[] };
      expect(own.total).toBe('144000');
      expect(own.lines.map((l) => [l.kind, l.amount, l.base])).toEqual([['compensation', '150000', undefined], ['contribution', '-6000', '150000']]);
      expect(JSON.stringify(own)).not.toContain('26250');
    });
  });

  describe('sécurité', () => {
    it('saisies dangereuses ou incohérentes refusées', async () => {
      const refused = async (body: object, field: string) => {
        const r = await create(body);
        expect([JSON.stringify(body), ...code(r)]).toEqual([JSON.stringify(body), 400, 'validation_error']);
        expect((r.body.fields as { field: string }[]).map((f) => f.field)).toContain(field);
      };
      for (const name of ['', '   ', '<script>alert(1)</script>', 'x"; drop table payroll.contribution; --', '=SOMME(A1)', '+33', '@import', 'a\nb', 'a\u0000b', 'a\u202eb', 'é'.repeat(61), 12, null, { $gt: '' }]) await refused({ name }, 'name');
      for (const employee of ['0', '-1', '100.001', '101', '4,5', '1e1', '4.1234', 'NaN', '4%', '', 4, ['4']]) await refused({ employee }, 'employee');
      await refused({ employee: undefined, employer: undefined }, 'employee');
      await refused({ mode: 'fixed', employee: '1500.5' }, 'employee'); // pas de centimes en franc CFA
      await refused({ mode: 'fixed', employee: '1500', employer: undefined, ceiling: '10' }, 'ceiling');
      await refused({ ceiling: '0' }, 'ceiling');
      await refused({ mode: 'both' }, 'mode');
      for (const types of [[], ['volunteer'], ['monthly_salary', 'monthly_salary'], ['x'], 'monthly_salary']) await refused({ types }, 'types');
      for (const excluded of [['x'], [staff.employeeId, staff.employeeId], ['00000000-0000-4000-8000-000000000000']]) await refused({ excluded }, 'excluded');
      for (const from of ['2026-13', '2026', '1999-01', `${month}-01`]) await refused({ from }, 'from');
      await refused({ companyId: owner.ctx.companyId }, 'companyId');
      expect(await items()).toEqual([]);
      for (const name of ['C.N.S.S. (part salariale)', 'Impôt sur le revenu 2,5 %', 'Taxe d\'apprentissage', '健康保険']) await add({ name });
      expect((await items()).map((i) => i.current!.name)).toContain('健康保険');
    });

    it('la base refuse seule ce que l\'API refuse', async () => {
      const id = await add();
      const db = t.app.get(DbService);
      const attempt = (s: Session, values: Record<string, unknown>) => db.withContext(s.ctx, (trx) => db.asPayroll(trx, () => {
        const v = { effective_from: `${month}-01`, name: 'X', mode: 'percent', employee_percent: 4, employee_minor: null, ceiling_minor: null, base_types: ['monthly_salary'], ...values };
        return sql`insert into payroll.contribution_version (company_id, contribution_id, version_no, effective_from, name, mode, employee_percent, employee_minor, ceiling_minor, currency, base_types, include_bonuses, created_by_membership_id)
          values (${s.ctx.companyId}, ${id}, 9, ${v.effective_from}::date, ${v.name}, ${v.mode}, ${v.employee_percent}, ${v.employee_minor}, ${v.ceiling_minor}, 'XOF', ${v.base_types}::text[], false, ${s.ctx.membershipId})`.execute(trx);
      }));
      for (const bad of [{ name: '<b>' }, { name: '=1' }, { name: ' x' }, { name: 'a\nb' }, { employee_percent: 0 }, { employee_percent: 101 }, { employee_percent: null }, { employee_minor: 5 },
        { mode: 'fixed' }, { mode: 'fixed', employee_percent: null, employee_minor: -5 }, { ceiling_minor: -1 }, { base_types: [] }, { base_types: ['volunteer'] }, { effective_from: `${month}-02` }]) {
        await expect(attempt(owner, bad)).rejects.toMatchObject({ code: '23514' });
      }
      await expect(attempt(staff, {})).rejects.toMatchObject({ code: 'JB065' });
      const run = (q: ReturnType<typeof sql>, role = true) => db.withContext(owner.ctx, (trx) => (role ? db.asPayroll(trx, () => q.execute(trx)) : q.execute(trx)));
      for (const q of [sql`update payroll.contribution_version set name = 'x'`, sql`delete from payroll.contribution_version`, sql`delete from payroll.contribution`]) await expect(run(q)).rejects.toMatchObject({ code: '42501' });
      await expect(run(sql`select * from payroll.contribution_version`, false)).rejects.toMatchObject({ code: '42501' });
    });

    it('droits : paie en lecture, finance et propriétaire en écriture, mot de passe exigé', async () => {
      const id = await add();
      const payroll = await t.addMember(owner, 'payroll_manager');
      const hr = await t.addMember(owner, 'hr_manager');
      await t.post('/auth/confirm-password', payroll, { password: PASSWORD });
      expect((await t.get('/payroll/contributions', payroll)).status).toBe(200);
      for (const s of [staff, hr]) expect((await t.get('/payroll/contributions', s)).status).toBe(403);
      for (const s of [staff, hr, payroll]) {
        expect((await create({ name: 'Autre' }, s)).status).toBe(403);
        expect((await t.post(`/payroll/contributions/${id}/changes`, s, rules())).status).toBe(403);
        expect((await t.post(`/payroll/contributions/${id}/end`, s, { from: current })).status).toBe(403);
      }
      const fresh = await t.addMember(owner, 'finance_manager');
      expect(code(await create({ name: 'Autre' }, fresh))).toEqual([403, 'password_confirmation_required']);
      expect(code(await t.post(`/payroll/contributions/${id}/end`, fresh, { from: current }))).toEqual([403, 'password_confirmation_required']);
    });

    it('nul ne s\'exclut lui-même, sauf le propriétaire ; une exclusion décidée par un autre est reconduite', async () => {
      expect(code(await create({ excluded: [finance.employeeId] }, finance))).toEqual([403, 'own_compensation_forbidden']);
      const id = await add({ excluded: [finance.employeeId] });
      expect((await t.post(`/payroll/contributions/${id}/changes`, finance, rules({ employee: '5', excluded: [finance.employeeId] }))).status).toBe(201);
    });

    it('une autre entreprise ne voit, ne change ni n\'exclut rien', async () => {
      const id = await add();
      const other = await t.registerCompany();
      await t.post('/auth/confirm-password', other, { password: PASSWORD });
      expect(await items(other)).toEqual([]);
      expect((await t.post(`/payroll/contributions/${id}/changes`, other, rules())).status).toBe(404);
      expect((await t.post(`/payroll/contributions/${id}/end`, other, { from: current })).status).toBe(404);
      expect((await create({ excluded: [staff.employeeId] }, other)).status).toBe(400);
      expect((await items())[0].endedFrom).toBeNull();
    });

    it('abonnement inactif : tout est refusé', async () => {
      await t.setSubscription(owner, 'expired');
      expect((await t.get('/payroll/contributions', owner)).status).toBe(402);
      expect((await create()).status).toBe(402);
    });
  });
});
