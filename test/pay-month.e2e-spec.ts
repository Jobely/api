import { sql } from 'kysely';
import { DbService } from '../src/database/db.service';
import { asOwner, createTestApp, PASSWORD, Session, TestApp } from './helpers';

type Member = Session & { employeeId: string };
interface Line { key: string; kind: string; type?: string; amount: string | null; proposed: string | null; overridden: boolean; editable: string; month?: string }
interface Item { employee: { id: string }; status: string; total: string; alerts: { code: string; count?: number }[]; version: string; canValidate: boolean; outdated: boolean; isOwn: boolean }
interface Sheet extends Item { lines: Line[]; gap: string | null; canEdit: boolean; validatedBy: string | null; preparedBy: string | null }

// Fuseau de l'entreprise de test : UTC.
const now = new Date();
const monthOf = (offset: number) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offset, 1)).toISOString().slice(0, 7);
const current = monthOf(0);
const month = monthOf(-1);
const before = monthOf(-2);

describe('Paie, lot 2 : préparer et valider le mois (e2e)', () => {
  let t: TestApp;
  let owner: Session;
  let payroll: Member;
  let finance: Member;
  let staff: Member;
  beforeAll(async () => { t = await createTestApp(); });
  beforeEach(async () => {
    owner = await t.registerCompany();
    staff = await t.addMember(owner, 'employee');
    payroll = await t.addMember(owner, 'payroll_manager');
    finance = await t.addMember(owner, 'finance_manager');
    await put('/leave/settings', owner, { workingDays: [1, 2, 3, 4, 5, 6, 7] });
    for (const s of [owner, payroll, finance]) await t.post('/auth/confirm-password', s, { password: PASSWORD });
  });
  afterAll(async () => { await t.app.close(); });

  const put = (path: string, s: Session, body: object) => t.http.put(path).set('Authorization', `Bearer ${s.token}`).send(body);
  const code = (r: { status: number; body: { code?: string } }) => [r.status, r.body.code];
  const pay = async (id: string, type: string, amount?: string, body: object = {}): Promise<string> => {
    const r = await t.post(`/payroll/compensations/${id}`, owner, { type, amount, effectiveFrom: `${before}-01`, ...body });
    expect(r.status).toBe(201);
    return r.body.items[0].id;
  };
  const list = async (s: Session = owner, m = month) => (await t.get(`/payroll/months/${m}`, s)).body as { items: Item[]; others: { id: string }[]; total: string; warnings: string[]; fourEyes: boolean };
  const item = async (id = staff.employeeId, s: Session = owner, m = month) => (await list(s, m)).items.find((i) => i.employee.id === id)!;
  const path = (id = staff.employeeId, m = month) => `/payroll/months/${m}/employees/${id}`;
  const sheet = async (id = staff.employeeId, m = month, s: Session = owner) => (await t.get(path(id, m), s)).body as Sheet;
  const send = async (action: 'prepare' | 'validate', s: Session, ids = [staff.employeeId], m = month, version?: string) => {
    const seen = await list(owner, m);
    return t.post(`/payroll/months/${m}/${action}`, s, {
      items: ids.map((id) => ({ employeeId: id, version: version ?? seen.items.find((i) => i.employee.id === id)?.version ?? '0'.repeat(32) })) });
  };
  const validate = (s: Session = owner, ids?: string[], m?: string) => send('validate', s, ids, m);
  /** Heures saisies puis confirmées par le propriétaire. */
  const worked = async (date: string, start = '08:00', end = '16:00', id = staff.employeeId) => {
    const r = await t.post('/time-entries', owner, { employeeId: id, date, start, end, reason: 'Saisie' });
    expect(r.status).toBe(201);
    expect((await t.post(`/time-entries/${r.body.id}/confirm`, owner, { version: 1 })).status).toBe(200);
  };
  const audits = (action: string) => asOwner<{ details: Record<string, unknown>; resource_id: string }>(
    'select details, resource_id from audit.audit_log where company_id = $1 and action = $2 order by id', [owner.ctx.companyId, action]);

  describe('calcul', () => {
    it('rassemble salaire, heures, bénévoles et personnes sans rémunération', async () => {
      const hourly = await t.addEmployee(owner, { firstName: 'Paul' });
      const volunteer = await t.addEmployee(owner, { firstName: 'Afi' });
      await pay(staff.employeeId, 'monthly_salary', '150000');
      await pay(hourly, 'hourly', '1000');
      await pay(volunteer, 'volunteer');
      await worked(`${month}-05`, '08:00', '16:30', hourly);
      const r = await list();
      expect(r).toMatchObject({ month, currency: 'XOF', total: '158500', warnings: ['hours_not_closed'], fourEyes: false });
      expect(r.items.map((i) => [i.employee.id, i.total, i.status, i.canValidate]).sort()).toEqual(
        [[staff.employeeId, '150000', 'open', true], [hourly, '8500', 'open', true]].sort());
      expect(r.others.map((o) => o.id)).toEqual(expect.arrayContaining([volunteer, payroll.employeeId, finance.employeeId]));
    });

    it('signale les heures en attente ; le mois en cours et un mois non clôturé n\'empêchent rien', async () => {
      await pay(staff.employeeId, 'hourly', '1000');
      await t.post('/time-entries', owner, { employeeId: staff.employeeId, date: `${month}-05`, start: '08:00', end: '09:00', reason: 'x' });
      expect((await item()).alerts).toEqual(expect.arrayContaining([{ code: 'no_hours' }, { code: 'hours_pending', count: 1 }]));
      expect((await list(owner, current)).warnings).toEqual(['month_not_ended']);
      expect((await validate()).status).toBe(200);
    });

    it('congé sans solde : retenue proposée, modifiable, puis remise au calcul', async () => {
      await pay(staff.employeeId, 'monthly_salary', '300000');
      const types = (await t.get('/leave/types', staff)).body.items as { id: string; name: string }[];
      const unpaid = types.find((x) => x.name === 'Congé sans solde')!.id;
      const leave = await t.post('/leave/requests', owner, { employeeId: staff.employeeId, typeId: unpaid, start: `${month}-10`, end: `${month}-12`, comment: 'x' });
      expect(leave.body.status).toBe('approved');
      const line = (await sheet()).lines.find((l) => l.kind === 'unpaid_absence') as Line & { days: number; ofDays: number };
      expect(line).toMatchObject({ days: 3, editable: 'amount', overridden: false });
      expect(line.amount).toBe(`-${Math.round(300000 * 3 / line.ofDays)}`);
      const changed = await put(`${path()}/lines/${line.key}`, payroll, { amount: '10000', reason: 'Accord' });
      expect(changed.status).toBe(200);
      expect(changed.body.total).toBe('290000');
      expect(changed.body.lines[1]).toMatchObject({ amount: '-10000', proposed: line.amount, overridden: true, reason: 'Accord' });
      const back = await t.del(`${path()}/lines/${line.key}`, payroll);
      expect(back.body.lines[1]).toMatchObject({ amount: line.amount, overridden: false });
      expect(code(await t.del(`${path()}/lines/${line.key}`, payroll))).toEqual([404, 'not_found']);
    });

    it('à la journée : impossible à valider tant que les jours ne sont pas saisis', async () => {
      const id = await pay(staff.employeeId, 'daily', '7500');
      expect(await item()).toMatchObject({ total: '0', canValidate: false, alerts: [{ code: 'quantity_missing' }] });
      expect(code(await validate())).toEqual([409, 'pay_incomplete']);
      const r = await put(`${path()}/lines/comp-${id}`, payroll, { quantity: '12.5' });
      expect(r.body).toMatchObject({ total: '93750', alerts: [] });
      expect(r.body.lines[0]).toMatchObject({ quantity: '12.50', rate: '7500', editable: 'quantity' });
    });

    it('primes, avances et retenues ; un total négatif ne se valide pas', async () => {
      await pay(staff.employeeId, 'stipend', '50000');
      const extra = (kind: string, amount: string) => t.post(`${path()}/extras`, payroll, { kind, label: `Ligne ${kind}`, amount });
      for (const [kind, amount, total] of [['bonus', '10000', '60000'], ['reimbursement', '5000', '65000'], ['advance', '20000', '45000'], ['deduction', '45001', '-1']]) {
        const r = await extra(kind, amount);
        expect([r.status, r.body.total]).toEqual([201, total]);
      }
      expect((await item()).alerts).toEqual([{ code: 'negative_total' }]);
      expect(code(await validate())).toEqual([409, 'pay_incomplete']);
      const last = (await sheet()).lines.at(-1)!;
      expect((await t.del(`${path()}/extras/${last.key.slice(6)}`, payroll)).body).toMatchObject({ total: '45000', alerts: [] });
    });

    it('forfait : versements sur plusieurs mois, reste à payer suivi', async () => {
      const id = await pay(staff.employeeId, 'fixed_contract', '300000');
      expect((await list()).others.map((o) => o.id)).toContain(staff.employeeId);
      await put(`${path(staff.employeeId, before)}/lines/comp-${id}`, owner, { amount: '100000' });
      expect((await validate(owner, undefined, before)).status).toBe(200);
      const next = await put(`${path()}/lines/comp-${id}`, owner, { amount: '250000' });
      expect(next.body.lines[0]).toMatchObject({ agreed: '300000', alreadyPaid: '100000', amount: '250000' });
      expect(next.body.alerts).toEqual([{ code: 'fixed_exceeded' }]);
      expect((await validate()).status).toBe(200); // signalé, pas bloqué
    });

    it('heures supplémentaires : majoration calculée une fois réglée par l\'entreprise', async () => {
      await pay(staff.employeeId, 'hourly', '1000');
      const monday = [...Array(7).keys()].map((i) => `${month}-0${i + 1}`).find((d) => new Date(`${d}T00:00:00Z`).getUTCDay() === 1)!;
      for (let i = 0; i < 5; i++) await worked(new Date(Date.parse(monday) + i * 86_400_000).toISOString().slice(0, 10), '08:00', '17:00');
      expect(await item()).toMatchObject({ total: '45000', alerts: [{ code: 'overtime', count: 300 }] });
      expect((await t.patch('/payroll/settings', finance, { overtimePercent: 20 })).body).toMatchObject({ overtimePercent: 20, overtimeWeeklyHours: 40 });
      expect(await item()).toMatchObject({ total: '46000', alerts: [] });
      await t.patch('/payroll/settings', finance, { overtimePercent: null, overtimeWeeklyHours: 45 });
      expect(await item()).toMatchObject({ total: '45000', alerts: [] });
    });
  });

  describe('validation', () => {
    beforeEach(async () => { await pay(staff.employeeId, 'monthly_salary', '150000'); });

    it('fige la paie : plus aucune saisie, ni seconde validation', async () => {
      const r = await validate(finance);
      expect(r.status).toBe(200);
      expect(r.body.items[0]).toMatchObject({ status: 'validated', total: '150000', canValidate: false });
      expect(code(await t.post(`${path()}/extras`, owner, { kind: 'bonus', label: 'Oubli', amount: '1' }))).toEqual([409, 'pay_validated']);
      expect(code(await validate())).toEqual([409, 'pay_validated']);
      expect(await sheet()).toMatchObject({ validatedBy: 'Kossi Mensah', canEdit: false, gap: null });
      const [o] = await asOwner<{ base_state: string }>('select base_state from payroll.payment_obligation where company_id = $1', [owner.ctx.companyId]);
      expect(o.base_state).toBe('pending');
    });

    it('exige le mot de passe et refuse ce qui a changé depuis l\'affichage', async () => {
      const seen = await item();
      await t.post(`${path()}/extras`, payroll, { kind: 'bonus', label: 'Prime', amount: '5000' });
      expect(code(await send('validate', owner, undefined, month, seen.version))).toEqual([409, 'pay_changed']);
      await asOwner('update platform.device_session set password_confirmed_at = null where id = $1', [owner.ctx.sessionId]);
      expect(code(await validate())).toEqual([403, 'password_confirmation_required']);
      expect((await item()).status).toBe('open');
    });

    it('tout ou rien : une seule paie incomplète et aucune n\'est validée', async () => {
      const other = await t.addEmployee(owner, { firstName: 'Paul' });
      await pay(other, 'daily', '7500');
      expect(code(await validate(owner, [staff.employeeId, other]))).toEqual([409, 'pay_incomplete']);
      expect((await item()).status).toBe('open');
    });

    it('deux validations simultanées : une seule passe', async () => {
      const { version } = await item();
      const both = await Promise.all([owner, finance].map((s) => t.post(`/payroll/months/${month}/validate`, s, { items: [{ employeeId: staff.employeeId, version }] })));
      expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    });

    it('un changement ultérieur est proposé sur le mois suivant, une seule fois', async () => {
      expect((await validate(owner, undefined, before)).status).toBe(200);
      const [{ id }] = (await t.get(`/payroll/compensations/${staff.employeeId}`, owner)).body.items;
      await t.post(`/payroll/compensations/${staff.employeeId}/${id}/changes`, owner, { amount: '160000', effectiveFrom: `${before}-01` });
      expect(await sheet(staff.employeeId, before)).toMatchObject({ total: '150000', gap: '10000', alerts: [{ code: 'changed_since' }] });
      const next = await sheet();
      expect(next.total).toBe('170000');
      expect(next.lines[1]).toMatchObject({ key: `adjust-${before}`, kind: 'adjustment', month: before, amount: '10000', editable: 'dismiss' });
      expect(code(await put(`${path()}/lines/adjust-${before}`, owner, { amount: '5' }))).toEqual([400, 'validation_error']);
      expect((await validate()).status).toBe(200);
      expect(await sheet(staff.employeeId, before)).toMatchObject({ total: '150000', gap: null, alerts: [] });
      expect((await sheet(staff.employeeId, current)).total).toBe('160000');
    });

    it('un écart écarté ne revient pas', async () => {
      await validate(owner, undefined, before);
      const [{ id }] = (await t.get(`/payroll/compensations/${staff.employeeId}`, owner)).body.items;
      await t.post(`/payroll/compensations/${staff.employeeId}/${id}/changes`, owner, { amount: '160000', effectiveFrom: `${before}-01` });
      expect((await put(`${path()}/lines/adjust-${before}`, owner, { amount: '0', reason: 'Déjà réglé' })).body.total).toBe('160000');
      expect((await validate()).status).toBe(200);
      expect((await sheet(staff.employeeId, current)).lines).toHaveLength(1);
    });
  });

  describe('double validation', () => {
    beforeEach(async () => {
      await pay(staff.employeeId, 'monthly_salary', '150000');
      expect((await t.patch('/payroll/settings', owner, { fourEyes: true })).body.fourEyes).toBe(true);
    });

    it('une autre personne valide exactement ce qui a été préparé', async () => {
      expect(await item()).toMatchObject({ canValidate: false });
      expect(code(await validate(finance))).toEqual([409, 'pay_not_prepared']);
      expect((await send('prepare', finance)).body.items[0]).toMatchObject({ status: 'prepared', canValidate: false });
      expect(code(await validate(finance))).toEqual([409, 'second_person_required']);
      await t.post(`${path()}/extras`, owner, { kind: 'bonus', label: 'Prime', amount: '1' });
      expect(await item()).toMatchObject({ status: 'prepared', outdated: true, canValidate: false });
      expect(code(await validate())).toEqual([409, 'pay_not_prepared']);
      expect((await send('prepare', payroll)).status).toBe(200);
      expect((await item(staff.employeeId, finance)).canValidate).toBe(true);
      const done = await validate(finance);
      expect(done.body.items[0]).toMatchObject({ status: 'validated', total: '150001' });
      expect(await sheet()).toMatchObject({ preparedBy: 'Kossi Mensah', validatedBy: 'Kossi Mensah' });
    });

    it('seul le propriétaire la règle', async () => {
      expect((await t.patch('/payroll/settings', finance, { fourEyes: false })).status).toBe(403);
      expect((await t.patch('/payroll/settings', payroll, { overtimePercent: 1 })).status).toBe(403);
      expect((await t.get('/payroll/settings', payroll)).body.fourEyes).toBe(true);
    });
  });

  describe('sa propre paie', () => {
    beforeEach(async () => { await pay(staff.employeeId, 'monthly_salary', '150000'); });

    it('visible une fois validée, sans motif interne ; l\'estimation seulement si l\'entreprise l\'autorise', async () => {
      const [{ id }] = (await t.get(`/payroll/compensations/${staff.employeeId}`, owner)).body.items;
      await put(`${path()}/lines/comp-${id}`, owner, { amount: '140000', reason: 'Note interne' });
      expect((await t.get('/payroll/mine', staff)).body).toEqual({ items: [], estimate: null });
      expect((await t.get(`/payroll/mine/${month}`, staff)).status).toBe(404);
      await validate();
      expect((await t.get('/payroll/mine', staff)).body.items).toEqual([{ month, currency: 'XOF', total: '140000', validatedAt: expect.any(String), payment: { status: 'pending', paid: '0', remaining: '140000' } }]);
      const own = (await t.get(`/payroll/mine/${month}`, staff)).body;
      expect(own.lines).toEqual([{ key: `comp-${id}`, kind: 'compensation', type: 'monthly_salary', amount: '140000' }]);
      expect(JSON.stringify(own)).not.toContain('Note interne');
      await t.patch('/payroll/settings', owner, { employeeSeesEstimate: true });
      expect((await t.get('/payroll/mine', staff)).body.estimate).toMatchObject({ month: current, total: '150000', validatedAt: null });
      expect((await audits('payroll.own.view')).length).toBeGreaterThan(0);
    });

    it('chacun ne voit que la sienne', async () => {
      const colleague = await t.addMember(owner, 'employee');
      await validate();
      expect((await t.get('/payroll/mine', colleague)).body.items).toEqual([]);
      expect((await t.get(`/payroll/mine/${month}`, colleague)).status).toBe(404);
    });

    it('nul ne saisit ni ne valide la sienne, sauf le propriétaire', async () => {
      await pay(finance.employeeId, 'monthly_salary', '200000');
      expect(await item(finance.employeeId, finance)).toMatchObject({ isOwn: true, canValidate: false });
      expect((await sheet(finance.employeeId, month, finance)).canEdit).toBe(false);
      expect(code(await t.post(`${path(finance.employeeId)}/extras`, finance, { kind: 'bonus', label: 'Moi', amount: '1' }))).toEqual([403, 'own_compensation_forbidden']);
      expect(code(await validate(finance, [finance.employeeId]))).toEqual([403, 'own_compensation_forbidden']);
      const me = (await t.get('/employees', owner)).body.items.find((e: { firstName: string }) => e.firstName === 'Amina').id;
      await pay(me, 'monthly_salary', '1000');
      expect((await list()).items.map((i) => i.employee.id)).not.toContain(me); // arrivée ce mois-ci
      expect((await validate(owner, [finance.employeeId])).status).toBe(200);
      expect((await validate(owner, [me], current)).status).toBe(200);
    });
  });

  describe('sécurité', () => {
    it('collaborateur, RH et responsable d\'équipe : aucun accès ; le responsable paie prépare sans valider', async () => {
      await pay(staff.employeeId, 'monthly_salary', '150000');
      const hr = await t.addMember(owner, 'hr_manager');
      const leader = await t.addMember(owner, 'team_leader');
      const { version } = await item();
      const seen = { items: [{ employeeId: staff.employeeId, version }] };
      for (const s of [staff, hr, leader]) {
        expect((await t.get(`/payroll/months/${month}`, s)).status).toBe(403);
        expect((await t.get(path(), s)).status).toBe(403);
        expect((await t.get('/payroll/settings', s)).status).toBe(403);
        expect((await t.post(`${path()}/extras`, s, { kind: 'bonus', label: 'x', amount: '1' })).status).toBe(403);
        expect((await t.post(`/payroll/months/${month}/prepare`, s, seen)).status).toBe(403);
      }
      expect((await t.post(`/payroll/months/${month}/validate`, payroll, seen)).status).toBe(403);
      expect((await t.post(`/payroll/months/${month}/prepare`, payroll, seen)).status).toBe(200);
    });

    it('une autre entreprise ne voit ni ne modifie rien', async () => {
      await pay(staff.employeeId, 'monthly_salary', '150000');
      await validate();
      const other = await t.registerCompany();
      await t.post('/auth/confirm-password', other, { password: PASSWORD });
      expect((await list(other)).items).toEqual([]);
      expect(code(await t.get(path(), other))).toEqual([404, 'employee_not_found']);
      expect((await t.post(`${path()}/extras`, other, { kind: 'bonus', label: 'x', amount: '1' })).status).toBe(404);
      expect((await t.post(`/payroll/months/${month}/validate`, other, { items: [{ employeeId: staff.employeeId, version: '0'.repeat(32) }] })).status).toBe(404);
    });

    it('rien n\'est lisible en base ni dans l\'audit ; chaque consultation est tracée', async () => {
      await pay(staff.employeeId, 'monthly_salary', '153917');
      await t.post(`${path()}/extras`, owner, { kind: 'bonus', label: 'Prime secrète', amount: '7331' });
      await sheet();
      await validate();
      for (const table of ['pay_input', 'payment_obligation', 'payment_status_event']) {
        const text = JSON.stringify(await asOwner(`select to_jsonb(x) as x from payroll.${table} x where company_id = $1`, [owner.ctx.companyId]));
        expect(text).not.toMatch(/153917|7331|161248|secrète/);
      }
      const log = JSON.stringify(await asOwner('select details from audit.audit_log where company_id = $1', [owner.ctx.companyId]));
      expect(log).not.toMatch(/153917|7331|161248|secrète/);
      expect((await audits('payroll.sheet.view'))[0]).toMatchObject({ resource_id: staff.employeeId, details: { month } });
      expect((await audits('payroll.month.view')).length).toBeGreaterThan(0);
      expect(await audits('payroll.validated')).toHaveLength(1);
    });

    it('la base protège seule une paie validée, et l\'accès hors du rôle paie', async () => {
      await pay(staff.employeeId, 'monthly_salary', '150000');
      await validate();
      const db = t.app.get(DbService);
      const as = (s: Session, statement: string) => db.withContext(s.ctx, (trx) => db.asPayroll(trx, () => sql.raw(statement).execute(trx)));
      for (const s of [
        `update payroll.payment_obligation set amount_enc = '\\x00'`, `update payroll.payment_obligation set validation_status = 'draft', validated_at = null, validated_by_membership_id = null`,
        `update payroll.payment_obligation set prepared_at = now()`,
      ]) await expect(as(owner, s)).rejects.toMatchObject({ code: 'JB062' });
      await expect(as(owner, `update payroll.payment_obligation set employee_id = '${finance.employeeId}'`)).rejects.toMatchObject({ code: '42501' });
      await expect(as(owner, 'delete from payroll.payment_obligation')).rejects.toMatchObject({ code: '42501' });
      await expect(as(owner, `insert into payroll.pay_input (company_id, pay_period_id, employee_id, line_key, version_no, created_by_membership_id)
        select company_id, pay_period_id, employee_id, 'adjust-2026-01', 1, '${owner.ctx.membershipId}' from payroll.payment_obligation`)).rejects.toMatchObject({ code: 'JB062' });
      await expect(db.withContext(owner.ctx, (trx) => sql`select 1 from payroll.pay_input`.execute(trx))).rejects.toMatchObject({ code: '42501' });
      // Valider sans en avoir le droit, ou au nom d'un autre.
      await send('prepare', payroll, undefined, before);
      const force = (by: string) => `update payroll.payment_obligation set validation_status = 'validated', validated_at = now(), validated_by_membership_id = '${by}' where validation_status = 'draft'`;
      await expect(as(payroll, force(payroll.ctx.membershipId))).rejects.toMatchObject({ code: 'JB065' });
      await expect(as(payroll, force(finance.ctx.membershipId))).rejects.toMatchObject({ code: 'JB065' });
    });

    it('saisies contrôlées : valeurs, lignes et mois', async () => {
      const id = await pay(staff.employeeId, 'monthly_salary', '150000');
      const line = `${path()}/lines/comp-${id}`;
      for (const body of [{}, { amount: '-5' }, { amount: '1e5' }, { amount: '12.5' }, { amount: 5 }, { quantity: '2' }, { minutes: 60 }, { amount: '1', minutes: 1 }, { amount: '1; drop table payroll.pay_input' }, { amount: '1', admin: true }]) {
        expect([JSON.stringify(body), (await put(line, owner, body)).status]).toEqual([JSON.stringify(body), 400]);
      }
      for (const key of ['comp-x', `extra-${id}`, 'adjust-2026-13', 'comp-%27']) expect((await put(`${path()}/lines/${key}`, owner, { amount: '1' })).status).toBe(400);
      expect(code(await put(`${path()}/lines/absence-${id}`, owner, { amount: '1' }))).toEqual([404, 'not_found']);
      for (const body of [{ kind: 'salary', label: 'x', amount: '1' }, { kind: 'bonus', label: '  ', amount: '1' }, { kind: 'bonus', label: 'x', amount: '0' }, { kind: 'bonus', label: 'x'.repeat(81), amount: '1' }]) {
        expect((await t.post(`${path()}/extras`, owner, body)).status).toBe(400);
      }
      const text = `Robert'); drop table payroll.pay_input;-- <b>`;
      expect((await t.post(`${path()}/extras`, owner, { kind: 'bonus', label: text, amount: '1' })).body.lines[1].label).toBe(text);
      expect((await t.get(`/payroll/months/${monthOf(1)}`, owner)).status).toBe(400);
      for (const body of [{ items: [] }, { items: [{ employeeId: staff.employeeId, version: 'x' }] }]) expect((await t.post(`/payroll/months/${month}/validate`, owner, body)).status).toBe(400);
      for (const body of [{ overtimeWeeklyHours: 0 }, { overtimePercent: -1 }, { fourEyes: 'oui' }]) expect((await t.patch('/payroll/settings', owner, body)).status).toBe(400);
    });

    it('abonnement inactif : tout est refusé', async () => {
      await t.setSubscription(owner, 'expired');
      expect((await t.get(`/payroll/months/${month}`, owner)).status).toBe(402);
      expect((await t.get('/payroll/mine', staff)).status).toBe(402);
    });
  });
});
