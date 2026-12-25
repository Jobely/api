import { sql } from 'kysely';
import { LeaveCreditService } from '../src/leave/leave-credit.service';
import { asOwner, createTestApp, Session, TestApp } from './helpers';

type Member = Session & { employeeId: string };
interface TypeRow { id: string; name: string; [k: string]: unknown }

// Fuseau de l'entreprise de test : UTC.
const now = new Date();
const iso = (monthOffset: number, day: number) =>
  new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + monthOffset, day)).toISOString().slice(0, 10);
const today = now.toISOString().slice(0, 10);

const CUSTOM = {
  name: 'Congé d\'examen', isPaid: true, requiresBalance: true, needsApproval: true, overdraw: 'block',
  daysPerMonth: null, maxDaysBack: 0, isConfidential: false,
};

describe('Congés : organisation et soldes', () => {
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

  const code = (r: { status: number; body: { code?: string } }) => [r.status, r.body.code];
  const put = (s: Session, workingDays: unknown) => t.http.put('/leave/settings').set('Authorization', `Bearer ${s.token}`).send({ workingDays });
  const types = async (s: Session = owner): Promise<TypeRow[]> => (await t.get('/leave/settings', s)).body.types;
  const typeOf = async (name: string, s: Session = owner) => (await types(s)).find((x) => x.name === name)!;
  const balances = (s: Session, employeeId?: string) => t.get(`/leave/balances${employeeId ? `?employeeId=${employeeId}` : ''}`, s);
  const adjust = async (s: Session, employeeId: string, days: number, body: object = {}) =>
    t.post('/leave/balances/adjust', s, { employeeId, typeId: (await typeOf('Congé payé')).id, days, reason: 'Solde de départ', ...body });
  const audits = (action: string) => asOwner<{ details: Record<string, unknown> }>(
    'select details from audit.audit_log where company_id = $1 and action = $2 order by id', [owner.ctx.companyId, action]);

  describe('types d\'absence', () => {
    it('propose un point de départ à chaque nouvelle entreprise', async () => {
      const r = await t.get('/leave/settings', hr);
      expect(r.status).toBe(200);
      expect(r.body.workingDays).toEqual([1, 2, 3, 4, 5, 6]);
      expect(r.body.types.map((x: TypeRow) => x.name)).toEqual(
        ['Congé payé', 'Permission', 'Maladie', 'Événement familial', 'Congé sans solde', 'Maternité', 'Paternité']);
      expect(r.body.types[0]).toEqual({
        id: expect.any(String), name: 'Congé payé', isPaid: true, requiresBalance: true, needsApproval: true, overdraw: 'warn',
        daysPerMonth: 2.5, maxDaysBack: 0, isConfidential: true, isActive: true,
      });
      expect(r.body.types[1]).toMatchObject({ requiresBalance: false, needsApproval: true, isConfidential: false });
      expect(r.body.types[2]).toMatchObject({ needsApproval: false, maxDaysBack: 31, isConfidential: true }); // simple déclaration
    });

    it('pays sans taux proposé : aucun crédit automatique', async () => {
      const [{ id }] = await asOwner<{ id: string }>(
        `insert into platform.company (legal_name, display_name, country_code, default_currency, default_timezone)
         values ('Dakar SARL', 'Dakar', 'SN', 'XOF', 'Africa/Dakar') returning id`);
      expect(await asOwner(`select days_per_month as rate, credited_until as until from absence.leave_type where company_id = $1 and code = 'paid'`, [id]))
        .toEqual([{ rate: null, until: null }]);
    });

    it('l\'entreprise crée, règle, désactive et réactive', async () => {
      const created = await t.post('/leave/types', hr, CUSTOM);
      expect(created.status).toBe(201);
      const custom = created.body.types.find((x: TypeRow) => x.name === CUSTOM.name);
      expect(custom).toEqual({ ...CUSTOM, id: expect.any(String), isActive: true });

      const sick = await typeOf('Maladie');
      const r = await t.patch(`/leave/types/${sick.id}`, owner, { needsApproval: true, maxDaysBack: null, isConfidential: false });
      expect(r.status).toBe(200);
      expect(await typeOf('Maladie')).toEqual({ ...sick, needsApproval: true, maxDaysBack: null, isConfidential: false });

      await t.patch(`/leave/types/${custom.id}`, hr, { isActive: false });
      expect((await types()).at(-1)).toMatchObject({ id: custom.id, isActive: false });
      expect((await t.post('/leave/types', hr, CUSTOM)).status).toBe(201); // nom redevenu libre
      expect(code(await t.patch(`/leave/types/${custom.id}`, hr, { isActive: true }))).toEqual([409, 'leave_type_name_taken']);
      expect(await audits('leave.type_update')).toEqual([
        { details: { fields: 'needsApproval,maxDaysBack,isConfidential' } }, { details: { fields: 'isActive' } }]);
    });

    it('refuse un nom déjà pris et des réglages incohérents', async () => {
      expect(code(await t.post('/leave/types', hr, { ...CUSTOM, name: 'maladie' }))).toEqual([409, 'leave_type_name_taken']);
      for (const bad of [
        { name: ' ' }, { daysPerMonth: 0 }, { daysPerMonth: 32 }, { daysPerMonth: 2.555 }, { daysPerMonth: 2, requiresBalance: false },
        { maxDaysBack: -1 }, { maxDaysBack: 400 }, { overdraw: 'never' }, { needsApproval: 'oui' }, { creditedUntil: today },
      ]) expect(code(await t.post('/leave/types', hr, { ...CUSTOM, ...bad }))).toEqual([400, 'validation_error']);
      const permission = await typeOf('Permission');
      for (const bad of [{ name: null }, { isActive: null }, { requiresBalance: null }, { daysPerMonth: 1 }])
        expect(code(await t.patch(`/leave/types/${permission.id}`, hr, bad))).toEqual([400, 'validation_error']);
      expect(await typeOf('Permission')).toEqual(permission);
    });

    it('un type qui n\'a plus de solde n\'est plus crédité', async () => {
      const paid = await typeOf('Congé payé');
      expect((await t.patch(`/leave/types/${paid.id}`, hr, { requiresBalance: false })).status).toBe(200);
      expect(await typeOf('Congé payé')).toMatchObject({ requiresBalance: false, daysPerMonth: null });
      expect((await balances(kossi)).body.balances).toEqual([]);
    });
  });

  it('jours décomptés : choisis par l\'entreprise', async () => {
    const r = await put(hr, [7, 1, 2, 3, 4]);
    expect(r.status).toBe(200);
    expect(r.body.workingDays).toEqual([1, 2, 3, 4, 7]);
    for (const bad of [[], [0], [8], [1, 1], ['1'], null]) expect((await put(hr, bad)).status).toBe(400);
    expect(await audits('leave.policy_update')).toEqual([{ details: { workingDays: '1,2,3,4,7' } }]);
  });

  it('jours fériés : gérés par les RH, visibles de tous', async () => {
    const day = { date: '2027-04-27', name: 'Fête de l\'indépendance' };
    const r = await t.post('/leave/holidays', hr, day);
    expect(r.status).toBe(201);
    expect(r.body.items).toEqual([{ ...day, id: expect.any(String), halfDay: false }]);
    await t.post('/leave/holidays', hr, { date: '2027-01-01', name: 'Jour de l\'an', halfDay: true });
    await t.post('/leave/holidays', hr, { date: '2028-01-01', name: 'Jour de l\'an' });
    const seen = await t.get('/leave/holidays?year=2027', kossi);
    expect(seen.body.items.map((h: { date: string }) => h.date)).toEqual(['2027-01-01', '2027-04-27']);
    expect(code(await t.post('/leave/holidays', hr, day))).toEqual([409, 'holiday_exists']);
    for (const bad of [{ date: '2027-02-30' }, { date: '27/04/2027' }, { name: '' }])
      expect((await t.post('/leave/holidays', hr, { ...day, ...bad })).status).toBe(400);
    expect((await t.get('/leave/holidays', kossi)).status).toBe(400);

    const id = r.body.items[0].id;
    expect(code(await t.del(`/leave/holidays/${id}`, kossi))).toEqual([403, 'permission_denied']);
    expect((await t.del(`/leave/holidays/${id}`, hr)).status).toBe(204);
    expect((await t.del(`/leave/holidays/${id}`, hr)).status).toBe(404);
  });

  describe('soldes', () => {
    it('les RH saisissent un solde de départ avec son motif ; l\'intéressé voit tout', async () => {
      const r = await adjust(hr, kossi.employeeId, 12.5);
      expect(r.status).toBe(200);
      expect(r.body).toMatchObject({ employeeId: kossi.employeeId, canAdjust: true });
      expect((await adjust(owner, kossi.employeeId, -14, { reason: 'Congés pris en 2026' })).status).toBe(200); // négatif permis
      const own = (await balances(kossi)).body;
      expect(own.canAdjust).toBe(false);
      expect(own.balances).toEqual([{ typeId: expect.any(String), name: 'Congé payé', days: -1.5, daysPerMonth: 2.5 }]);
      expect(own.movements).toEqual([
        { id: expect.any(String), type: 'adjustment', typeName: 'Congé payé', days: -14, date: today, reason: 'Congés pris en 2026', by: 'Amina Koffi' },
        { id: expect.any(String), type: 'adjustment', typeName: 'Congé payé', days: 12.5, date: today, reason: 'Solde de départ', by: 'Kossi Mensah' },
      ]);
      const trail = await audits('leave.balance_adjust');
      expect(trail).toEqual([{ details: { movementId: expect.any(String), own: false } }, { details: { movementId: expect.any(String), own: false } }]);
    });

    it('nul ne corrige son propre solde, sauf le propriétaire (tracé)', async () => {
      expect(code(await adjust(hr, hr.employeeId, 5))).toEqual([409, 'own_balance_forbidden']);
      const mine = (await balances(owner)).body;
      expect(mine.canAdjust).toBe(true);
      expect((await balances(hr)).body.canAdjust).toBe(false);
      expect((await adjust(owner, mine.employeeId, 5)).status).toBe(200);
      expect(await audits('leave.balance_adjust')).toEqual([{ details: { movementId: expect.any(String), own: true } }]);
    });

    it('refuse une correction incomplète, un type sans solde ou une fiche archivée', async () => {
      for (const bad of [{ days: 0 }, { days: 1.234 }, { days: 1000 }, { reason: '  ' }, { typeId: (await typeOf('Maladie')).id }])
        expect(code(await adjust(hr, kossi.employeeId, 1, bad))).toEqual([400, 'validation_error']);
      const gone = await t.addEmployee(owner, { status: 'archived' });
      expect((await adjust(hr, gone, 1)).status).toBe(409);
      expect((await balances(hr, gone)).body.canAdjust).toBe(false);
    });

    it('un collègue, un responsable ou un administrateur ne voit pas le solde d\'un autre', async () => {
      const admin = await t.addMember(owner, 'company_admin');
      const leader = await t.addMember(owner, 'team_leader');
      const other = await t.addEmployee(owner);
      for (const s of [kossi, admin, leader]) expect((await balances(s, other)).status).toBe(404);
      for (const s of [kossi, leader, admin]) expect(code(await adjust(s, other, 5))).toEqual([403, 'permission_denied']);
      expect((await audits('access.denied')).filter((a) => a.details.permission === 'leave.adjust_balance').length).toBeGreaterThanOrEqual(3);
    });
  });

  describe('crédit mensuel', () => {
    const run = () => t.app.get(LeaveCreditService).run();
    /** Fait comme si le crédit avait démarré il y a `months` mois terminés. */
    const startedAgo = (months: number) => asOwner(
      `update absence.leave_type set credited_until = $2 where company_id = $1 and code = 'paid'`, [owner.ctx.companyId, iso(-months, 0)]);
    const credits = async (s: Session, id?: string) => (await balances(s, id)).body.movements
      .map((m: { type: string; days: number; date: string }) => [m.type, m.days, m.date]);

    it('rien avant la fin du premier mois', async () => {
      await run();
      expect(await credits(kossi)).toEqual([]);
    });

    it('rattrape les mois terminés, une seule fois, même lancé deux fois en même temps', async () => {
      await startedAgo(2);
      await Promise.all([run(), run()]);
      await run();
      expect(await credits(kossi)).toEqual([['accrual', 2.5, iso(0, 0)], ['accrual', 2.5, iso(-1, 0)]]);
      expect((await balances(kossi)).body.balances[0].days).toBe(5);
    });

    it('arrivée en cours de mois : au prorata, à la demi-journée ; rien avant l\'arrivée ni pour une fiche archivée', async () => {
      const mid = await t.addEmployee(owner, { hiredOn: iso(-1, 16) });
      const late = await t.addEmployee(owner, { hiredOn: iso(0, 1) });
      const gone = await t.addEmployee(owner, { status: 'archived' });
      await startedAgo(2);
      await run();
      const days = Number(iso(0, 0).slice(8));
      expect(await credits(owner, mid)).toEqual([['accrual', Math.round((2.5 * (days - 15) / days) * 2) / 2, iso(0, 0)]]);
      expect(await credits(owner, late)).toEqual([]);
      expect(await credits(owner, gone)).toEqual([]);
    });

    it('un crédit arrêté puis repris ne rattrape pas l\'interruption', async () => {
      await startedAgo(3);
      const { id } = await typeOf('Congé payé');
      await t.patch(`/leave/types/${id}`, hr, { daysPerMonth: null });
      await run();
      await t.patch(`/leave/types/${id}`, hr, { daysPerMonth: 2 });
      await run();
      expect(await credits(kossi)).toEqual([]);
    });
  });

  describe('permissions et isolation', () => {
    it('un collaborateur ne règle rien', async () => {
      const { id } = await typeOf('Permission');
      for (const r of [
        await t.get('/leave/settings', kossi), await put(kossi, [1]), await t.post('/leave/types', kossi, CUSTOM),
        await t.patch(`/leave/types/${id}`, kossi, { isPaid: false }), await t.post('/leave/holidays', kossi, { date: today, name: 'x' }),
      ]) expect(code(r)).toEqual([403, 'permission_denied']);
    });

    it('un RH limité à un département ne change pas les règles de toute l\'entreprise', async () => {
      const departmentId = await t.addDepartment(owner, 'Atelier');
      const local = await t.addMember(owner, 'hr_manager', { type: 'department', id: departmentId });
      const inside = await t.addEmployee(owner, { departmentId });
      expect(code(await t.get('/leave/settings', local))).toEqual([403, 'permission_denied']);
      expect(code(await put(local, [1]))).toEqual([403, 'permission_denied']);
      expect((await adjust(local, inside, 3)).status).toBe(200);
      expect((await adjust(local, kossi.employeeId, 3)).status).toBe(404);
    });

    it('rien ne passe d\'une entreprise à l\'autre', async () => {
      const other = await t.registerCompany();
      const theirs = await typeOf('Congé payé', other);
      const holiday = (await t.post('/leave/holidays', other, { date: '2027-05-01', name: 'Fête du travail' })).body.items[0];
      expect((await types()).some((x) => x.id === theirs.id)).toBe(false);
      expect((await t.patch(`/leave/types/${theirs.id}`, owner, { name: 'Pris' })).status).toBe(404);
      expect((await t.del(`/leave/holidays/${holiday.id}`, owner)).status).toBe(404);
      expect((await t.get('/leave/holidays?year=2027', owner)).body.items).toEqual([]);
      expect((await balances(other, kossi.employeeId)).status).toBe(404);
      expect((await adjust(owner, kossi.employeeId, 1, { typeId: theirs.id })).status).toBe(400);
      await put(owner, [1]);
      expect((await t.get('/leave/settings', other)).body.workingDays).toEqual([1, 2, 3, 4, 5, 6]);
    });

    it('un abonnement expiré bloque les congés', async () => {
      await t.setSubscription(owner, 'trialing', new Date(Date.now() - 1000));
      expect(code(await t.get('/leave/settings', owner))).toEqual([402, 'subscription_restricted']);
      expect((await balances(kossi)).status).toBe(402);
    });
  });

  describe('la base refuse aussi', () => {
    const raw = (s: Session, q: ReturnType<typeof sql>) => t.db.withContext(s.ctx, (trx) => q.execute(trx));
    const move = (s: Session, typeId: string, type: string, days: number, by: string | null = s.ctx.membershipId) => raw(s, sql`
      insert into absence.leave_ledger_entry (company_id, employee_id, leave_type_id, entry_type, quantity, effective_on, reason, created_by_membership_id)
      values (${s.ctx.companyId}, ${kossi.employeeId}, ${typeId}, ${type}, ${days}, current_date, 'test', ${by})`);

    it('un crédit posé à la main, un mouvement sans auteur, une réécriture', async () => {
      const { id } = await typeOf('Congé payé');
      await expect(move(owner, id, 'accrual', 10)).rejects.toMatchObject({ code: '42501' });
      await expect(move(owner, id, 'adjustment', 10, null)).rejects.toMatchObject({ code: '42501' });
      await expect(move(kossi, id, 'adjustment', 10)).rejects.toMatchObject({ code: 'JB051' });
      await adjust(hr, kossi.employeeId, 2);
      await expect(raw(owner, sql`update absence.leave_ledger_entry set quantity = 20`)).rejects.toThrow();
      await expect(raw(owner, sql`delete from absence.leave_ledger_entry`)).rejects.toThrow();
      await expect(raw(owner, sql`delete from absence.leave_type`)).rejects.toMatchObject({ code: '42501' });
      await expect(raw(owner, sql`update absence.leave_type set credited_until = '2020-01-31'`)).rejects.toMatchObject({ code: '42501' });
      await expect(raw(owner, sql`select absence.credit_leave()`)).rejects.toMatchObject({ code: '42501' });
      await expect(raw(owner, sql`select absence.seed_company(${owner.ctx.companyId})`)).rejects.toMatchObject({ code: '42501' });
    });

    it('dépasser le solde : permis par défaut, refusé si l\'entreprise l\'a choisi', async () => {
      const { id } = await typeOf('Congé payé');
      await move(owner, id, 'taken', -3);
      await t.patch(`/leave/types/${id}`, owner, { overdraw: 'block' });
      await expect(move(owner, id, 'taken', -1)).rejects.toMatchObject({ code: 'JB050' });
      expect((await balances(kossi)).body.balances[0].days).toBe(-3);
    });
  });
});
