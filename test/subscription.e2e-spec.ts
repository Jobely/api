import { asOwner, createTestApp, Session, TestApp, uniq } from './helpers';
import { sql } from 'kysely';

const DAY = 86_400_000;

describe('Abonnement', () => {
  let t: TestApp;
  let owner: Session;
  let uemoa: string;
  const plan = {} as Record<'small' | 'medium' | 'big' | 'free' | 'hidden' | 'unpriced', string>;

  const addPlan = async (name: string, limit: number, month: number | null, year: number | null, isPublic = true) => {
    const [{ id }] = await asOwner<{ id: string }>(
      'insert into billing.plan (code, name, is_public, sort_order) values ($1, $2, $3, 100) returning id', [`${name}${uniq()}`, name, isPublic]);
    await asOwner(`insert into billing.plan_entitlement values ($1, 'max_employees', to_jsonb($2::int))`, [id, limit]);
    for (const [interval, amount] of [['month', month], ['year', year]] as const) if (amount !== null) await setPrice(id, interval, amount);
    return id;
  };
  const setPrice = async (planId: string, interval: string, amount: number, region = uemoa, currency = 'XOF') => {
    await asOwner('update billing.plan_price set is_active = false where plan_id = $1 and billing_interval = $2 and region_id = $3', [planId, interval, region]);
    await asOwner('insert into billing.plan_price (plan_id, billing_interval, currency, amount_minor, region_id) values ($1, $2, $3, $4, $5)',
      [planId, interval, currency, amount, region]);
  };

  beforeAll(async () => {
    t = await createTestApp();
    uemoa = (await asOwner<{ id: string }>("select id from billing.price_region where code = 'uemoa'"))[0].id;
    plan.small = await addPlan('Petite', 2, 5000, 50_000);
    plan.medium = await addPlan('Moyenne', 5, 8000, 80_000);
    plan.big = await addPlan('Grande', 50, 15_000, 150_000);
    plan.free = await addPlan('Offerte', 2, 0, 0);
    plan.hidden = await addPlan('Privée', 5, 9000, 90_000, false);
    plan.unpriced = await addPlan('Sur devis', 500, null, null);
  });
  afterAll(async () => {
    await asOwner('update billing.plan set is_public = false, is_active = false where id = any($1)', [Object.values(plan)]);
    await t.app.close();
  });
  beforeEach(async () => { owner = await t.registerCompany(); });

  const result = (r: { status: number; body: { code?: string } }) => [r.status, r.body.code];
  const overview = async (s = owner) => (await t.get('/subscription', s)).body;
  const change = (planId: string, interval = 'month', s = owner) => t.post('/subscription/change', s, { planId, interval });
  const quote = (body: object = {}) => t.post('/subscription/quote', owner, body);
  /** Simule la confirmation du prestataire, que l'API ne peut pas encore déclencher (lot paiement). */
  const settle = async (i: { id: string; total: string; currency: string }) =>
    (await asOwner<{ ok: boolean }>('select billing.settle_invoice($1, $2, $3) as ok', [i.id, Number(i.total), i.currency]))[0].ok;
  const subscribe = async (planId: string, interval = 'month') => {
    const r = await change(planId, interval);
    expect(r.status).toBe(200);
    if (r.body.invoice.status === 'open') expect(await settle(r.body.invoice)).toBe(true);
    return r.body;
  };
  /** Fait passer le temps pour l'entreprise : recule toutes ses dates. */
  const travel = async (days: number, s = owner) => {
    const p = [s.ctx.companyId, days];
    await asOwner(`update billing.paid_period set starts_at = starts_at - make_interval(days => $2), ends_at = ends_at - make_interval(days => $2),
      grace_ends_at = grace_ends_at - make_interval(days => $2),
      anchor_day = extract(day from (ends_at - make_interval(days => $2)) at time zone 'UTC') where company_id = $1`, p);
    await asOwner('update billing.subscription set trial_ends_at = trial_ends_at - make_interval(days => $2) where company_id = $1', p);
    await asOwner('update billing.invoice set expires_at = expires_at - make_interval(days => $2) where company_id = $1', p);
  };
  const endTrial = () => travel(20);
  const days = (from: string | Date, to: string | Date = new Date()) => (new Date(from).getTime() - new Date(to).getTime()) / DAY;
  const access = async () => (await t.get('/employees', owner)).status;

  describe('souscription', () => {
    it('pendant l\'essai : état, formules et prix de la région', async () => {
      const o = await overview();
      expect(o).toMatchObject({
        state: 'trialing', plan: { code: 'starter' }, paidUntil: null, next: null, openInvoice: null, cancelAtPeriodEnd: false,
        region: { code: 'uemoa', currency: 'XOF' }, employees: 1, employeeLimit: 10,
      });
      const { available, plans } = (await t.get('/subscription/plans', owner)).body;
      expect(available).toBe(true);
      const byId = (id: string) => plans.find((p: { id: string }) => p.id === id);
      expect(byId(plan.small)).toMatchObject({
        isCurrent: false, entitlements: { max_employees: 2 },
        prices: [{ interval: 'month', currency: 'XOF', amount: '5000' }, { interval: 'year', currency: 'XOF', amount: '50000' }],
      });
      expect(byId(plan.unpriced).prices).toEqual([]);
      expect(byId(plan.hidden)).toBeUndefined();
    });

    it('une demande ne donne aucun droit ; le règlement ouvre la formule et conserve les jours d\'essai', async () => {
      const q = await quote({ planId: plan.big, interval: 'month' });
      expect(q.body).toMatchObject({ kind: 'start', price: '15000', credit: '0', total: '15000', currency: 'XOF', employees: 1, employeeLimit: 50 });
      expect((await overview()).openInvoice).toBeNull(); // un devis n'enregistre rien

      const r = await change(plan.big);
      expect(r.body).toMatchObject({ kind: 'start', invoice: { status: 'open', number: null, total: '15000', plan: 'Grande', buyerName: 'Atelier SARL', buyerCountry: 'TG' } });
      expect(await overview()).toMatchObject({ state: 'trialing', employeeLimit: 10, openInvoice: { id: r.body.invoice.id } });

      expect(await settle(r.body.invoice)).toBe(true);
      const o = await overview();
      expect(o).toMatchObject({ state: 'active', plan: { id: plan.big }, interval: 'month', employeeLimit: 50, openInvoice: null });
      expect(days(o.paidUntil)).toBeGreaterThan(14 + 27);
      expect(days(o.graceEndsAt, o.paidUntil)).toBeCloseTo(7, 1);
      const paid = (await t.get(`/subscription/invoices/${r.body.invoice.id}`, owner)).body;
      expect(paid).toMatchObject({ status: 'paid', total: '15000', periodEnd: o.paidUntil });
      expect(paid.number).toMatch(/^JBL-\d{4}-\d{6}$/);
    });

    it('après l\'essai, tout est bloqué sauf l\'abonnement ; le paiement débloque', async () => {
      await endTrial();
      expect(await access()).toBe(402);
      expect(await overview()).toMatchObject({ state: 'expired' });
      expect((await t.get('/subscription/plans', owner)).status).toBe(200);
      const { invoice } = await subscribe(plan.small);
      expect(invoice.total).toBe('5000');
      expect(await access()).toBe(200);
      expect(days((await overview()).paidUntil)).toBeLessThan(32);
    });

    it('règlement : montant et devise exacts, idempotent, même en double simultané', async () => {
      const { invoice } = (await change(plan.small)).body;
      await expect(settle({ ...invoice, total: '1' })).rejects.toThrow('amount_mismatch');
      await expect(settle({ ...invoice, currency: 'EUR' })).rejects.toThrow('amount_mismatch');
      expect((await Promise.all([settle(invoice), settle(invoice), settle(invoice)])).sort()).toEqual([false, false, true]);
      expect(await asOwner('select 1 from billing.paid_period where company_id = $1', [owner.ctx.companyId])).toHaveLength(1);
    });

    it('numéros de facture consécutifs ; une demande abandonnée n\'en consomme pas', async () => {
      const number = async (id: string) => Number((await t.get(`/subscription/invoices/${id}`, owner)).body.number.slice(9));
      const first = (await subscribe(plan.small)).invoice.id;
      await change(plan.medium);
      await change(plan.big, 'year');
      const second = (await subscribe(plan.big)).invoice.id;
      expect(await number(second)).toBe((await number(first)) + 1);
      expect((await t.get('/subscription/invoices', owner)).body.items.map((i: { status: string }) => i.status)).toEqual(['paid', 'paid']);
    });

    it('double clic : une seule demande en attente ; un autre choix remplace la précédente', async () => {
      const rs = await Promise.all([change(plan.small), change(plan.small), change(plan.small)]);
      expect(new Set(rs.map((r) => r.body.invoice.id)).size).toBe(1);
      const other = (await change(plan.big)).body.invoice;
      expect((await overview()).openInvoice.id).toBe(other.id);
      await expect(settle(rs[0].body.invoice)).rejects.toThrow('invoice_not_open');
    });

    it('formule à prix nul : active sans paiement', async () => {
      const { invoice } = (await change(plan.free)).body;
      expect(invoice).toMatchObject({ status: 'paid', total: '0' });
      expect(await overview()).toMatchObject({ state: 'active', plan: { id: plan.free } });
    });

    it('refus : formule privée, sans prix, inconnue ; données invalides', async () => {
      expect(result(await change(plan.hidden))).toEqual([409, 'plan_unavailable']);
      expect(result(await change(plan.unpriced))).toEqual([409, 'price_unavailable']);
      expect(result(await change('00000000-0000-4000-8000-000000000000'))).toEqual([409, 'plan_unavailable']);
      for (const body of [{}, { planId: plan.small }, { planId: 'x', interval: 'month' }, { planId: plan.small, interval: 'week' }, { planId: plan.small, interval: 'month', total: '1' }]) {
        expect(result(await t.post('/subscription/change', owner, body))).toEqual([400, 'validation_error']);
      }
      expect(result(await quote({ planId: plan.small }))).toEqual([400, 'validation_error']);
      expect(result(await t.post('/subscription/renew', owner))).toEqual([409, 'no_active_subscription']);
      await subscribe(plan.small);
      expect(result(await change(plan.hidden))).toEqual([409, 'plan_unavailable']);
      expect(result(await change(plan.small))).toEqual([409, 'already_on_plan']);
    });
  });

  describe('changement de formule', () => {
    beforeEach(endTrial);

    it('passage supérieur : immédiat, temps restant déduit', async () => {
      await subscribe(plan.small);
      const total = days((await overview()).paidUntil);
      await travel(15);
      const credit = Math.floor(5000 * (total - 15) / total);
      const r = (await change(plan.big)).body;
      expect(r.kind).toBe('upgrade');
      expect(Math.abs(Number(r.invoice.credit) - credit)).toBeLessThanOrEqual(1);
      expect(Number(r.invoice.total)).toBe(15_000 - Number(r.invoice.credit));
      expect((await overview()).plan.id).toBe(plan.small); // rien avant le paiement
      await settle(r.invoice);
      const o = await overview();
      expect(o).toMatchObject({ state: 'active', plan: { id: plan.big }, employeeLimit: 50 });
      expect(days(o.paidUntil)).toBeGreaterThan(27);
    });

    it('passage inférieur : à l\'échéance, sans paiement immédiat ni suppression', async () => {
      await subscribe(plan.medium);
      for (let i = 0; i < 3; i++) await t.addEmployee(owner);
      const r = (await change(plan.small)).body;
      expect(r).toEqual({ kind: 'schedule', invoice: null });
      const { paidUntil } = await overview();
      expect(await overview()).toMatchObject({ plan: { id: plan.medium }, next: { planId: plan.small, startsAt: expect.any(String), paid: false } });

      const renewal = (await t.post('/subscription/renew', owner)).body;
      expect(renewal).toMatchObject({ kind: 'renewal', invoice: { plan: 'Petite', total: '5000', credit: '0', periodStart: paidUntil } });
      await settle(renewal.invoice);
      // Payé d'avance : la formule actuelle reste en vigueur jusqu'à sa date.
      expect(await overview()).toMatchObject({ plan: { id: plan.medium }, employeeLimit: 5, next: { planId: plan.small, paid: true } });
      expect(result(await t.post('/subscription/renew', owner))).toEqual([409, 'already_renewed']);
      expect(result(await change(plan.small, 'year'))).toEqual([409, 'already_renewed']);

      await travel(32); // aucune tâche planifiée : la date suffit
      expect(await overview()).toMatchObject({ state: 'active', plan: { id: plan.small }, employeeLimit: 2, employees: 4, next: null });
      expect((await t.get('/employees', owner)).body.items).toHaveLength(4);
      expect(result(await t.post('/employees', owner, { firstName: 'A', lastName: 'B' }))).toEqual([409, 'employee_limit_reached']);
    });

    it('reprendre sa formule annule le passage inférieur prévu', async () => {
      await subscribe(plan.big);
      await change(plan.small);
      expect((await change(plan.big)).body).toEqual({ kind: 'keep', invoice: null });
      expect((await overview()).next).toBeNull();
      expect((await t.post('/subscription/renew', owner)).body.invoice.total).toBe('15000');
    });

    it('mois → année : immédiat ; année → mois : à l\'échéance, même pour une formule supérieure', async () => {
      await subscribe(plan.small);
      const up = (await change(plan.small, 'year')).body;
      expect(up.kind).toBe('upgrade');
      await settle(up.invoice);
      expect(days((await overview()).paidUntil)).toBeGreaterThan(364);
      expect((await change(plan.small, 'month')).body.kind).toBe('schedule');
      expect((await change(plan.big, 'month')).body.kind).toBe('schedule');
      expect((await change(plan.big, 'year')).body.kind).toBe('upgrade');
    });

    it('un temps restant supérieur au nouveau prix allonge la durée au lieu d\'être perdu', async () => {
      await subscribe(plan.small);
      await settle((await t.post('/subscription/renew', owner)).body.invoice); // deux mois payés : 10 000
      const r = (await change(plan.medium)).body;                               // 8 000
      expect(r).toMatchObject({ kind: 'upgrade', invoice: { status: 'paid', total: '0' } });
      const o = await overview();
      expect(o).toMatchObject({ plan: { id: plan.medium }, next: null });
      expect(days(o.paidUntil) / 30.4).toBeCloseTo(10_000 / 8000, 1);
      // La valeur reste entière pour le passage suivant.
      expect(Number((await change(plan.big)).body.invoice.credit)).toBeGreaterThanOrEqual(9990);
    });

    it('nouveau prix au renouvellement ; les factures existantes ne changent pas', async () => {
      const p = await addPlan('Tarif', 5, 5000, null);
      const first = (await subscribe(p)).invoice;
      const pending = (await t.post('/subscription/renew', owner)).body.invoice;
      await setPrice(p, 'month', 6000);
      const renewal = (await t.post('/subscription/renew', owner)).body.invoice;
      expect([pending.total, renewal.total]).toEqual(['5000', '6000']);
      expect((await t.get(`/subscription/invoices/${first.id}`, owner)).body.total).toBe('5000');
      // Retirée de la vente : ses abonnés peuvent encore la renouveler, pas les autres.
      await asOwner('update billing.plan set is_active = false, is_public = false where id = $1', [p]);
      expect((await t.post('/subscription/renew', owner)).status).toBe(200);
      const other = await t.registerCompany();
      expect(result(await change(p, 'month', other))).toEqual([409, 'plan_unavailable']);
    });
  });

  describe('échéance et résiliation', () => {
    beforeEach(async () => { await endTrial(); await subscribe(plan.small); });

    it('7 jours de grâce, puis blocage sans suppression ; payer pendant la grâce ne décale pas la période', async () => {
      const left = Math.ceil(days((await overview()).paidUntil));
      await travel(left);
      const o = await overview();
      expect(o.state).toBe('grace');
      expect(await access()).toBe(200);
      const inGrace = (await t.post('/subscription/renew', owner)).body.invoice;
      expect(inGrace.periodStart).toBe(o.paidUntil);
      await travel(7);
      expect((await overview()).state).toBe('expired');
      expect(await access()).toBe(402);
      expect((await t.get('/subscription/invoices', owner)).body.items).toHaveLength(2);
      const late = (await t.post('/subscription/renew', owner)).body.invoice; // la première demande a expiré
      expect(late.id).not.toBe(inGrace.id);
      await settle(late);
      expect(await access()).toBe(200);
      expect(days((await overview()).paidUntil)).toBeGreaterThan(27);
    });

    it('payé pendant la grâce : la période suit la précédente, les jours de grâce ne sont pas offerts', async () => {
      const { paidUntil } = await overview();
      const left = Math.ceil(days(paidUntil)) + 3;
      await travel(left);
      const end = (await overview()).paidUntil;
      const { invoice } = await subscribe(plan.big); // la formule est libre, sans déduction : rien ne reste à déduire
      const o = await overview();
      expect(o).toMatchObject({ state: 'active', plan: { id: plan.big } });
      expect((await t.get(`/subscription/invoices/${invoice.id}`, owner)).body).toMatchObject({ status: 'paid', periodStart: end, credit: '0' });
      expect(days(o.paidUntil)).toBeLessThan(29);
      expect(days(o.paidUntil)).toBeGreaterThan(23);
    });

    it('résiliation : accès jusqu\'à la date payée, sans grâce ; annulable ; annule la demande en attente', async () => {
      const pending = (await t.post('/subscription/renew', owner)).body.invoice;
      expect((await t.post('/subscription/cancel', owner)).status).toBe(204);
      await expect(settle(pending)).rejects.toThrow('invoice_not_open');
      expect(await overview()).toMatchObject({ state: 'active', cancelAtPeriodEnd: true, openInvoice: null });
      expect((await t.post('/subscription/resume', owner)).status).toBe(204);
      expect((await overview()).cancelAtPeriodEnd).toBe(false);
      await t.post('/subscription/cancel', owner);
      await travel(32);
      expect((await overview()).state).toBe('expired');
      expect(await access()).toBe(402);
      expect(result(await t.post('/subscription/resume', owner))).toEqual([409, 'no_active_subscription']);
      await subscribe(plan.small);
      expect(await overview()).toMatchObject({ state: 'active', cancelAtPeriodEnd: false });
    });

    it('un abonnement suspendu par Jobely ne se rétablit pas en payant', async () => {
      await asOwner("update billing.subscription set status = 'suspended' where company_id = $1", [owner.ctx.companyId]);
      expect(result(await change(plan.big))).toEqual([409, 'subscription_suspended']);
      expect(await access()).toBe(402);
    });

    it('échéance du 31 : 31 janvier → 28 février → 31 mars ; 29 février → 28 février', async () => {
      const add = async (d: string, i: string, anchor: number) =>
        (await asOwner<{ d: Date }>('select billing.add_interval($1, $2, $3) as d', [d, i, anchor]))[0].d.toISOString().slice(0, 16);
      expect(await add('2027-01-31T10:30Z', 'month', 31)).toBe('2027-02-28T10:30');
      expect(await add('2027-02-28T10:30Z', 'month', 31)).toBe('2027-03-31T10:30');
      expect(await add('2027-12-15T23:59Z', 'month', 15)).toBe('2028-01-15T23:59');
      expect(await add('2028-02-29T00:00Z', 'year', 29)).toBe('2029-02-28T00:00');
    });
  });

  describe('régions', () => {
    const moveTo = (country: string) => asOwner('update platform.company set country_code = $2 where id = $1', [owner.ctx.companyId, country]);

    it('pays hors région : indisponible ; région désactivée aussi ; prix et devise de la région sinon', async () => {
      const [{ id: standard }] = await asOwner<{ id: string }>('select default_region_id as id from billing.settings');
      await moveTo('JP');
      expect((await overview()).region).toMatchObject({ code: 'standard', currency: 'EUR' });
      await asOwner('update billing.settings set default_region_id = null');
      expect((await t.get('/subscription/plans', owner)).body.available).toBe(false);
      expect((await overview()).region).toBeNull();
      expect(result(await change(plan.small))).toEqual([409, 'region_unavailable']);

      const [r] = await asOwner<{ id: string }>("insert into billing.price_region (code, name, currency) values ($1, 'Japon test', 'EUR') returning id", [`jp${uniq()}`]);
      await asOwner("insert into billing.price_region_country values ('JP', $1)", [r.id]);
      try {
        expect(result(await change(plan.small))).toEqual([409, 'price_unavailable']);
        await setPrice(plan.small, 'month', 1990, r.id, 'EUR');
        expect((await change(plan.small)).body.invoice).toMatchObject({ currency: 'EUR', total: '19.90' });
        await asOwner('update billing.price_region set is_active = false where id = $1', [r.id]);
        expect(result(await change(plan.small))).toEqual([409, 'region_unavailable']);
      } finally {
        await asOwner('update billing.settings set default_region_id = $1', [standard]);
        await asOwner("delete from billing.price_region_country where country_code = 'JP'");
      }
    });

    it('la région est figée au premier paiement : changer de pays ne change pas le tarif', async () => {
      await subscribe(plan.small);
      await moveTo('JP');
      expect((await overview()).region.code).toBe('uemoa');
      expect((await t.post('/subscription/renew', owner)).body.invoice).toMatchObject({ currency: 'XOF', total: '5000' });
    });
  });

  describe('sécurité', () => {
    const routes = [
      ['get', '/subscription'], ['get', '/subscription/plans'], ['get', '/subscription/invoices'], ['post', '/subscription/quote'],
      ['post', '/subscription/change'], ['post', '/subscription/renew'], ['post', '/subscription/cancel'], ['post', '/subscription/resume'],
    ] as const;

    it('sans jeton : 401 ; employé : 403 partout, même entreprise bloquée ; administrateur : lecture seule ; finance : gestion', async () => {
      const employee = await t.addMember(owner, 'employee');
      const admin = await t.addMember(owner, 'company_admin');
      const finance = await t.addMember(owner, 'finance_manager');
      await endTrial();
      for (const [method, path] of routes) {
        expect((await t.http[method](path)).status).toBe(401);
        const call = (s: Session) => (method === 'get' ? t.get(path, s) : t.post(path, s, path.endsWith('change') ? { planId: plan.small, interval: 'month' } : {}));
        expect(result(await call(employee))).toEqual([403, 'permission_denied']);
        expect((await call(admin)).status).toBe(method === 'get' ? 200 : 403);
        expect((await call(finance)).status).not.toBe(403);
      }
    });

    it('une entreprise ne voit ni ne règle rien d\'une autre', async () => {
      const { invoice } = await subscribe(plan.small);
      const other = await t.registerCompany();
      expect(result(await t.get(`/subscription/invoices/${invoice.id}`, other))).toEqual([404, 'not_found']);
      expect((await t.get('/subscription/invoices', other)).body.items).toEqual([]);
      expect(await overview(other)).toMatchObject({ state: 'trialing', plan: { code: 'starter' } });
      const seen = await t.db.withContext(other.ctx, (trx) => sql`select 1 from billing.paid_period`.execute(trx));
      expect(seen.rows).toHaveLength(0);
      const spy = await t.db.withContext(other.ctx, (trx) => sql<{ s: string | null }>`select billing.subscription_state(${owner.ctx.companyId}) as s`.execute(trx));
      expect(spy.rows[0].s).toBeNull();
    });

    it.each([
      ["update billing.subscription set status = 'active'"], ["update billing.subscription set trial_ends_at = now() + interval '9 years'"],
      ["update billing.invoice set status = 'paid'"], ['update billing.invoice set total_minor = 0'], ['delete from billing.paid_period'],
      ["update billing.paid_period set ends_at = ends_at + interval '9 years'"], ['insert into billing.paid_period (company_id) values (app.current_company())'],
      ["select billing.settle_invoice('00000000-0000-4000-8000-000000000000', 0, 'XOF')"], ['select 1 from billing.psp_event'], ['select 1 from billing.invoice_counter'],
    ])('la base interdit au code client : %s', async (query) => {
      await expect(t.db.withContext(owner.ctx, (trx) => sql.raw(query).execute(trx))).rejects.toMatchObject({ code: '42501' });
      await expect(t.db.withAdmin((trx) => sql.raw(query).execute(trx))).rejects.toMatchObject({ code: '42501' });
    });

    it('chaque action est auditée, sans montant', async () => {
      await subscribe(plan.big);
      await change(plan.small);
      await t.post('/subscription/cancel', owner);
      const rows = await asOwner<{ action: string; actor_membership_id: string; details: object }>(
        "select action, actor_membership_id, details from audit.audit_log where company_id = $1 and action like 'subscription.%' order by id", [owner.ctx.companyId]);
      expect(rows.map((r) => r.action)).toEqual(['subscription.start', 'subscription.schedule', 'subscription.cancel']);
      expect(new Set(rows.map((r) => r.actor_membership_id))).toEqual(new Set([owner.ctx.membershipId]));
      expect(JSON.stringify(rows)).not.toContain('15000');
    });
  });
});
