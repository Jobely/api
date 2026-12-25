import { sql } from 'kysely';
import { DbService } from '../src/database/db.service';
import { asOwner, createTestApp, PASSWORD, Session, TestApp } from './helpers';

type Member = Session & { employeeId: string };
interface Payout { id: string; paidOn: string; amount: string; method: string; reference: string | null; by: string; cancelled: { reason: string; by: string } | null; canCancel: boolean }
interface Payment { status: string; paid: string; remaining: string }
interface Item { employee: { id: string }; version: string; total: string; payment: Payment | null; canPay: boolean }
interface Month { items: Item[]; total: string; paid: string; remaining: string }

const now = new Date();
const today = now.toISOString().slice(0, 10);
const monthOf = (offset: number) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offset, 1)).toISOString().slice(0, 7);
const [before, month] = [-2, -1].map(monthOf);

describe('Paie, lot 4 : versements et documents (e2e)', () => {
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
    for (const s of [owner, payroll, finance]) await t.post('/auth/confirm-password', s, { password: PASSWORD });
  });
  afterAll(async () => { await t.app.close(); });

  const code = (r: { status: number; body: { code?: string } }) => [r.status, r.body.code];
  const field = (r: { status: number; body: { fields?: { field: string; rules: string[] }[] } }) => [r.status, r.body.fields?.[0]];
  const salary = async (amount = '150000', id = staff.employeeId) =>
    expect((await t.post(`/payroll/compensations/${id}`, owner, { type: 'monthly_salary', amount, effectiveFrom: `${before}-01` })).status).toBe(201);
  const list = async (s: Session = owner) => (await t.get(`/payroll/months/${month}`, s)).body as Month;
  const item = async (id = staff.employeeId, s: Session = owner) => (await list(s)).items.find((i) => i.employee.id === id)!;
  const path = (id = staff.employeeId) => `/payroll/months/${month}/employees/${id}`;
  const payouts = async (id = staff.employeeId) => (await t.get(path(id), owner)).body.payouts as Payout[];
  const validate = async (ids = [staff.employeeId]) => {
    const seen = await list();
    const r = await t.post(`/payroll/months/${month}/validate`, owner, { items: ids.map((id) => ({ employeeId: id, version: seen.items.find((i) => i.employee.id === id)!.version })) });
    expect(r.status).toBe(200);
  };
  const record = (amount: string, remaining: string, s: Session = owner, body: object = {}, id = staff.employeeId) =>
    t.post(`/payroll/months/${month}/payouts`, s, { items: [{ employeeId: id, remaining, amount }], paidOn: today, method: 'mobile_money', ...body });
  const audits = (action: string) => asOwner<{ details: Record<string, unknown> }>('select details from audit.audit_log where company_id = $1 and action = $2 order by id', [owner.ctx.companyId, action]);
  const base = async (id = staff.employeeId) => (await asOwner<{ base_state: string }>('select base_state from payroll.payment_obligation where employee_id = $1', [id]))[0].base_state;

  describe('versements', () => {
    it('à payer, partiel, puis payé ; la personne voit ses versements', async () => {
      await salary();
      expect(await item()).toMatchObject({ payment: null, canPay: false });
      await validate();
      expect(await item()).toMatchObject({ payment: { status: 'pending', paid: '0', remaining: '150000' }, canPay: true });
      expect(await base()).toBe('pending');

      const first = await record('100000', '150000', payroll, { reference: '  TX-118 ' });
      expect(first.status).toBe(200);
      expect(first.body).toMatchObject({ paid: '100000', remaining: '50000', items: [{ payment: { status: 'partial', paid: '100000', remaining: '50000' }, canPay: true }] });
      expect(await base()).toBe('partial');

      expect((await record('50000', '50000', finance, { method: 'cash' })).body.items[0]).toMatchObject({ payment: { status: 'paid', remaining: '0' }, canPay: false });
      expect(await base()).toBe('paid');
      expect(await payouts()).toMatchObject([
        { amount: '100000', method: 'mobile_money', reference: 'TX-118', paidOn: today, cancelled: null, canCancel: true }, { amount: '50000', method: 'cash', reference: null }]);

      const mine = (await t.get(`/payroll/mine/${month}`, staff)).body;
      expect(mine.payment).toEqual({ status: 'paid', paid: '150000', remaining: '0' });
      expect(mine.payouts).toEqual([
        { paidOn: today, amount: '100000', method: 'mobile_money', reference: 'TX-118' }, { paidOn: today, amount: '50000', method: 'cash', reference: null }]);
      expect((await t.get('/payroll/mine', staff)).body.items[0].payment.status).toBe('paid');
    });

    it('un second envoi du même versement est refusé, même simultané', async () => {
      await salary();
      await validate();
      const both = await Promise.all([record('70000', '150000'), record('70000', '150000')]);
      expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
      expect(code(both.find((r) => r.status === 409)!)).toEqual([409, 'payment_changed']);
      expect((await payouts()).length).toBe(1);
    });

    it('refuse un montant, une date ou un moyen impossibles', async () => {
      await salary();
      await validate();
      expect(field(await record('150001', '150000'))).toEqual([400, { field: 'amount', rules: ['max'] }]);
      expect(field(await record('0', '150000'))).toEqual([400, { field: 'amount', rules: ['min'] }]);
      expect(field(await record('10.5', '150000'))).toEqual([400, { field: 'amount', rules: ['currencyDecimals'] }]);
      const tomorrow = new Date(now.getTime() + 2 * 86_400_000).toISOString().slice(0, 10);
      expect(field(await record('1000', '150000', owner, { paidOn: tomorrow }))).toEqual([400, { field: 'paidOn', rules: ['notFuture'] }]);
      expect(field(await record('1000', '150000', owner, { paidOn: `${before}-28` }))).toEqual([400, { field: 'paidOn', rules: ['notBeforeMonth'] }]);
      for (const body of [{ paidOn: '2026-02-31' }, { method: 'bitcoin' }, { reference: 'x'.repeat(81) }, { items: [] }, { extra: 1 }, { items: [{ employeeId: staff.employeeId, remaining: '150000', amount: "1'; drop table x" }] }]) {
        expect([(await record('1000', '150000', owner, body)).status, body]).toEqual([400, body]);
      }
      expect(await payouts()).toEqual([]);
    });

    it('plusieurs paies à la fois : tout ou rien, et seulement validées', async () => {
      const other = await t.addEmployee(owner, { firstName: 'Paul' });
      await salary();
      await salary('90000', other);
      await validate();
      const both = { items: [{ employeeId: staff.employeeId, remaining: '150000', amount: '150000' }, { employeeId: other, remaining: '90000', amount: '90000' }] };
      expect(code(await record('', '', owner, both))).toEqual([409, 'pay_not_validated']);
      expect(await payouts()).toEqual([]);
      await validate([other]);
      expect((await record('', '', owner, both)).body).toMatchObject({ total: '240000', paid: '240000', remaining: '0' });
    });

    it('annuler : motif obligatoire, versement conservé, paie de nouveau à payer', async () => {
      await salary();
      await validate();
      await record('150000', '150000', payroll);
      const [{ id }] = await payouts();
      const cancel = (reason?: string, s: Session = owner, target = id) => t.post(`${path()}/payouts/${target}/cancel`, s, { reason });
      expect((await cancel()).status).toBe(400);
      expect((await cancel('   ')).status).toBe(400);
      const r = await cancel('Virement rejeté de 150000', finance);
      expect(r.status).toBe(200);
      expect(r.body).toMatchObject({ payment: { status: 'pending', paid: '0', remaining: '150000' }, canPay: true, payouts: [{ id, amount: '150000', cancelled: { reason: 'Virement rejeté de 150000' }, canCancel: false }] });
      expect(await base()).toBe('pending');
      expect(code(await cancel('encore'))).toEqual([409, 'payout_cancelled']);
      expect(code(await cancel('x', owner, '00000000-0000-4000-8000-000000000000'))).toEqual([404, 'not_found']);
      expect((await t.get(`/payroll/mine/${month}`, staff)).body.payouts).toEqual([]);
      expect((await record('150000', '150000')).status).toBe(200);
    });

    it('total nul : rien à verser', async () => {
      await salary('20000');
      await t.post(`${path()}/extras`, owner, { kind: 'advance', label: 'Avance', amount: '20000' });
      await validate();
      expect(await item()).toMatchObject({ total: '0', payment: { status: 'paid', paid: '0', remaining: '0' }, canPay: false });
      expect(await base()).toBe('paid');
    });

    it('rien n\'est lisible en base ni dans l\'audit ; rien ne s\'y modifie', async () => {
      await salary('151357');
      await validate();
      await record('151357', '151357', owner, { reference: 'REF-SECRETE' });
      const [{ id }] = await payouts();
      await t.post(`${path()}/payouts/${id}/cancel`, owner, { reason: 'MOTIF-SECRET' });
      const [row] = await asOwner<{ raw: string }>(
        `select (select string_agg(encode(data_enc, 'escape'), '') from payroll.payout where company_id = $1) || (select string_agg(encode(data_enc, 'escape'), '') from payroll.payout_cancellation where company_id = $1) as raw`, [owner.ctx.companyId]);
      expect(row.raw).not.toMatch(/151357|SECRET/);
      const log = JSON.stringify([...(await audits('payroll.payout.recorded')), ...(await audits('payroll.payout.cancelled'))]);
      expect(log).toContain(id);
      expect(log).not.toMatch(/151357|SECRET/);
      const db = t.app.get(DbService);
      for (const q of [sql`update payroll.payout set paid_on = paid_on - 1`, sql`delete from payroll.payout`, sql`delete from payroll.payout_cancellation`]) {
        await expect(db.withContext(owner.ctx, (trx) => db.asPayroll(trx, () => q.execute(trx)))).rejects.toThrow();
      }
    });
  });

  describe('droits', () => {
    it('ni le collaborateur ni les RH ; nul ne note son propre versement, sauf le propriétaire', async () => {
      const hr = await t.addMember(owner, 'hr_manager');
      await salary();
      await salary('200000', payroll.employeeId);
      await asOwner('update hr.employee set hired_on = null where id = $1', [await ownerEmployee()]); // embauché ce mois-ci par défaut
      await salary('300000', await ownerEmployee());
      await validate([staff.employeeId, payroll.employeeId, await ownerEmployee()]);
      for (const s of [staff, hr]) expect(code(await record('1000', '150000', s))).toEqual([403, 'permission_denied']);
      expect(await item(payroll.employeeId, payroll)).toMatchObject({ canPay: false });
      expect(code(await record('200000', '200000', payroll, {}, payroll.employeeId))).toEqual([403, 'own_compensation_forbidden']);
      expect((await record('200000', '200000', finance, {}, payroll.employeeId)).status).toBe(200);
      const [{ id }] = await payouts(payroll.employeeId);
      expect(code(await t.post(`${path(payroll.employeeId)}/payouts/${id}/cancel`, payroll, { reason: 'x' }))).toEqual([403, 'own_compensation_forbidden']);
      expect((await record('300000', '300000', owner, {}, await ownerEmployee())).status).toBe(200);
    });
    const ownerEmployee = async () => (await asOwner<{ id: string }>('select id from hr.employee where membership_id = $1', [owner.ctx.membershipId]))[0].id;

    it('écrire directement en base ne contourne pas les contrôles', async () => {
      await salary();
      const seen = await list();
      await t.post(`/payroll/months/${month}/prepare`, payroll, { items: [{ employeeId: staff.employeeId, version: seen.items[0].version }] });
      const db = t.app.get(DbService);
      const insert = (s: Session, by = s.ctx.membershipId) => db.withContext(s.ctx, (trx) => db.asPayroll(trx, () => sql`
        insert into payroll.payout (company_id, id, obligation_id, paid_on, method, data_enc, key_id, created_by_membership_id)
        select ${owner.ctx.companyId}, gen_random_uuid(), o.id, current_date, 'cash', 'x', 'k', ${by} from payroll.payment_obligation o where o.employee_id = ${staff.employeeId}`.execute(trx)));
      await expect(insert(owner)).rejects.toMatchObject({ code: 'JB067' }); // préparée, pas validée
      await validate();
      await expect(insert(staff)).rejects.toMatchObject({ code: 'JB065' });
      await expect(insert(owner, payroll.ctx.membershipId)).rejects.toMatchObject({ code: 'JB065' });
    });

    it('une autre entreprise ne voit, ne note ni ne télécharge rien', async () => {
      await salary();
      await validate();
      await record('150000', '150000');
      const [{ id }] = await payouts();
      const other = await t.registerCompany();
      await t.post('/auth/confirm-password', other, { password: PASSWORD });
      expect((await record('1000', '0', other)).status).toBe(404);
      expect((await t.post(`${path()}/payouts/${id}/cancel`, other, { reason: 'x' })).status).toBe(404);
      expect((await t.get(`${path()}/recap`, other)).status).toBe(404);
      expect(code(await t.get(`/payroll/months/${month}/export?content=pays`, other))).toEqual([409, 'nothing_to_export']);
    });
  });

  describe('documents', () => {
    const pdf = (url: string, s: Session) => t.get(url, s).buffer(true).parse((res, done) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c)).on('end', () => done(null, Buffer.concat(chunks)));
    });
    const pages = (b: Buffer) => b.toString('latin1').match(/\/Type \/Page\b/g)?.length;

    it('récapitulatif PDF : paie validée seulement, pour l\'entreprise et pour la personne', async () => {
      await salary();
      expect(code(await t.get(`${path()}/recap`, owner))).toEqual([409, 'pay_not_validated']);
      expect(code(await t.get(`/payroll/mine/${month}/recap`, staff))).toEqual([409, 'pay_not_validated']);
      await validate();
      for (const [url, s, name] of [[`${path()}/recap`, payroll, 'recapitulatif-paie'], [`/payroll/mine/${month}/recap`, staff, 'recapitulatif-paie'], [`/payroll/mine/${month}/recap?lang=en`, staff, 'pay-summary']] as const) {
        const r = await pdf(url, s);
        expect(r.status).toBe(200);
        expect(r.headers).toMatchObject({ 'content-type': 'application/pdf', 'cache-control': 'no-store', 'content-disposition': `attachment; filename="${name}-${month}.pdf"` });
        expect((r.body as Buffer).subarray(0, 5).toString()).toBe('%PDF-');
        expect(pages(r.body as Buffer)).toBe(1);
      }
      expect((await audits('payroll.recap.downloaded')).length).toBe(3);
      expect((await t.get(`${path()}/recap`, staff)).status).toBe(403);
      expect((await t.get(`${path()}/recap?lang=de`, owner)).status).toBe(400);
    });

    it('PDF : plusieurs pages si besoin, sans page vide', async () => {
      await salary();
      for (let i = 0; i < 40; i++) expect((await t.post(`${path()}/extras`, owner, { kind: 'bonus', label: `Prime Ɖɛŋu ${i}`, amount: '1000' })).status).toBe(201);
      await validate();
      expect(pages((await pdf(`${path()}/recap`, owner)).body as Buffer)).toBe(2);
    });

    it('export : mot de passe, paies validées seulement, montants en nombres, textes sans formule', async () => {
      const other = await t.addEmployee(owner, { firstName: 'Paul' });
      await salary();
      await salary('90000', other);
      await t.post('/payroll/contributions', owner, { name: 'Caisse', mode: 'percent', employee: '4.5', employer: '10', types: ['monthly_salary'], includeBonuses: false, excluded: [], from: before });
      await t.post(`${path()}/extras`, owner, { kind: 'bonus', label: '=HYPERLINK("http://x";"a")', amount: '1000' });
      const url = `/payroll/months/${month}/export?content=`;
      expect(code(await t.get(`${url}pays`, owner))).toEqual([409, 'nothing_to_export']);
      await validate();
      await asOwner('update platform.device_session set password_confirmed_at = null where user_id = $1', [finance.ctx.userId]);
      expect(code(await t.get(`${url}pays`, finance))).toEqual([403, 'password_confirmation_required']);
      expect((await t.get(`${url}pays`, staff)).status).toBe(403);
      expect((await t.get(`${url}tout`, owner)).status).toBe(400);

      const r = await t.get(`${url}pays`, payroll);
      expect(r.headers).toMatchObject({ 'content-type': 'text/csv; charset=utf-8', 'cache-control': 'no-store', 'content-disposition': `attachment; filename="paie-detail-${month}.csv"` });
      const rows = r.text.replace('\ufeff', '').trim().split('\r\n');
      expect(rows[0]).toBe("Mois;Matricule;Nom;Prénom;Catégorie;Libellé;Base;Taux (%);Montant;Part de l'entreprise;Devise");
      expect(rows.slice(1).map((l) => l.split(';').slice(4).join(';'))).toEqual([
        'Rémunération;Salaire mensuel;;;150000;;XOF',
        `Prime;"'=HYPERLINK(""http://x"";""a"")";;;1000;;XOF`,
        'Cotisation;Caisse;150000;4,5;-6750;;XOF',
        "Cotisation de l'entreprise;Caisse;150000;10;;15000;XOF"]);
      expect(r.text).not.toContain('Paul'); // non validée

      expect(code(await t.get(`${url}payouts`, owner))).toEqual([409, 'nothing_to_export']);
      await record('100000', '144250', owner, { reference: '+229 90' });
      const paid = await t.get(`${url}payouts&lang=en`, owner);
      expect(paid.text.trim().split('\r\n')[1].split(',').slice(4)).toEqual([today, 'Mobile money', "'+229 90", '100000', 'XOF']);
      expect((await audits('payroll.exported')).map((a) => a.details)).toEqual([{ month, content: 'pays', rows: 4 }, { month, content: 'payouts', rows: 1 }]);
    });
  });
});
