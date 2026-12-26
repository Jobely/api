process.env.ADMIN_ENCRYPTION_KEY ??= Buffer.alloc(32, 7).toString('base64');
import { sql } from 'kysely';
import { CompanyPurgeService } from '../src/account-deletion/company-purge.service';
import { signedAdmin, TestAdmin } from './admin-account';
import { AGREED, asOwner, createTestApp, PASSWORD, Session, TestApp, uniq } from './helpers';

const DAY = 86_400_000;
const inDays = (n: number) => new Date(Date.now() + n * DAY);
const LIST = ['id', 'name', 'legalName', 'country', 'createdAt', 'state', 'plan', 'interval', 'trialEndsAt', 'paidUntil', 'graceEndsAt', 'cancelAtPeriodEnd', 'deletionAt'].sort();
interface Month { month: string; signups: number; customers: number; departures: number; deletions: number }

describe('Entreprises et tableau de bord de l\'équipe', () => {
  let t: TestApp;
  let viewer: TestAdmin;

  beforeAll(async () => { t = await createTestApp(); viewer = await signedAdmin(t, `lecture${uniq()}@demo.test`, 'viewer'); });
  afterAll(async () => { await t.app.close(); });

  const read = async (path: string) => {
    const r = await t.http.get(`/admin${path}`).set('Authorization', `Bearer ${viewer.token}`);
    return Object.assign(r.body, { status: r.status });
  };
  const ids = (list: { items: { id: string }[] }) => list.items.map((c) => c.id);
  const named = async (name: string, legalName = `${name} SARL`): Promise<Session> => {
    const r = await t.http.post('/auth/register-company').send({
      legalName, displayName: name, countryCode: 'TG', currency: 'XOF', timezone: 'Africa/Lome', ownerFirstName: 'Amina', ownerLastName: 'Secretnom', email: `patron${uniq()}@demo.test`, password: PASSWORD, ...AGREED,
    });
    expect(r.status).toBe(201);
    await asOwner('update platform.user_account set email_verified_at = now() where id = $1', [t.session(r.body.accessToken).ctx.userId]);
    return t.session(r.body.accessToken);
  };
  const subscribe = async (s: Session, code = 'starter') => {
    const plan = (await t.get('/subscription/plans', s)).body.plans.find((p: { code: string }) => p.code === code);
    const { invoice } = (await t.post('/subscription/change', s, { planId: plan.id, interval: 'month' })).body;
    await asOwner('select billing.settle_invoice($1, $2, $3)', [invoice.id, Number(invoice.total) * (invoice.currency === 'EUR' ? 100 : 1), invoice.currency]);
    return invoice as { id: string; total: string };
  };
  const askDeletion = async (s: Session) => {
    await t.post('/auth/confirm-password', s, { password: PASSWORD });
    expect((await t.post('/me/deletion', s)).status).toBe(200);
  };
  const purge = async (s: Session) => {
    await askDeletion(s);
    await asOwner("update platform.company set deletion_at = now() - interval '1 minute' where id = $1", [s.ctx.companyId]);
    expect(await t.app.get(CompanyPurgeService).run()).toBe(1);
  };

  describe('liste', () => {
    it('cherche dans le nom et la raison sociale, sans tenir compte des majuscules ni des caractères spéciaux', async () => {
      const mark = uniq();
      const a = await named(`Boulangerie ${mark}`, 'Pains du Lac'), b = await named('Autre', `Garage_${mark}% SA`);
      expect(ids(await read(`/companies?search=${mark}`))).toEqual([b, a].map((s) => s.ctx.companyId));
      expect(ids(await read(`/companies?search=BOULANGERIE ${mark}`))).toEqual([a.ctx.companyId]);
      expect(ids(await read(`/companies?search=${encodeURIComponent(`_${mark}%`)}`))).toEqual([b.ctx.companyId]);
      expect(await read(`/companies?search=${mark}rien`)).toMatchObject({ items: [], nextCursor: null });
    });
    it('états : essai, payée, grâce, expirée, suspendue, suppression prévue', async () => {
      const mark = uniq();
      const make = async (name: string) => named(`${name} ${mark}`);
      const trial = await make('Essai'), ended = await make('Fin'), active = await make('Payée'), grace = await make('Grâce'), out = await make('Partie'), stopped = await make('Suspendue'), leaving = await make('Suppression');
      await t.setSubscription(ended, 'trialing', inDays(-1));
      await subscribe(active, 'business');
      await t.setSubscription(grace, 'active', inDays(-40), inDays(-2), inDays(5));
      await t.setSubscription(out, 'active', inDays(-60), inDays(-20), inDays(-13));
      await t.setSubscription(stopped, 'suspended', inDays(-40), inDays(20));
      await askDeletion(leaving);
      const found = async (state: string) => ids(await read(`/companies?search=${mark}&state=${state}`));
      expect(await found('trialing')).toEqual([leaving, trial].map((s) => s.ctx.companyId));
      expect(await found('expired')).toEqual([out, ended].map((s) => s.ctx.companyId));
      expect(await found('active')).toEqual([active.ctx.companyId]);
      expect(await found('grace')).toEqual([grace.ctx.companyId]);
      expect(await found('suspended')).toEqual([stopped.ctx.companyId]);
      expect(await found('deletion')).toEqual([leaving.ctx.companyId]);
      const { items: [row] } = await read(`/companies?search=${mark}&state=active`);
      expect(row).toMatchObject({ name: `Payée ${mark}`, country: 'TG', plan: 'Startup', interval: 'month', cancelAtPeriodEnd: false, deletionAt: null, paidUntil: expect.any(String) });
      // Exactement ces champs : ni personne, ni adresse, ni effectif.
      expect(Object.keys(row).sort()).toEqual(LIST);
    });
    it('pages sans trou ni doublon, même avec deux entreprises créées au même instant', async () => {
      const mark = uniq();
      const made = [];
      for (let i = 0; i < 5; i++) made.push((await named(`Page${i} ${mark}`)).ctx.companyId);
      await asOwner("update platform.company set created_at = '2026-01-05' where id = any($1)", [made]);
      const seen: string[] = [];
      let cursor: string | null = null;
      do {
        const page: { items: { id: string }[]; nextCursor: string | null } = await read(`/companies?search=${mark}&limit=2${cursor ? `&cursor=${cursor}` : ''}`);
        seen.push(...ids(page));
        cursor = page.nextCursor;
      } while (cursor);
      expect(seen).toHaveLength(5);
      expect([...seen].sort()).toEqual([...made].sort());
    });
    it.each(['?state=x', '?cursor=x', '?limit=0', '?limit=101', '?search=a&search=b', '?inconnu=1'])('%s est refusé', async (query) => {
      expect(await read(`/companies${query}`)).toMatchObject({ status: 400, code: 'validation_error' });
    });
  });

  describe('une entreprise', () => {
    it('abonnement, factures et historique, sans aucune donnée RH', async () => {
      const s = await named(`Atelier ${uniq()}`);
      const email = (await t.get('/me', s)).body.user.email as string;
      await t.post('/employees', s, { firstName: 'Prénomsecret', lastName: 'Nomsecret' });
      const invoice = await subscribe(s);
      const c = await read(`/companies/${s.ctx.companyId}`);
      expect(c).toMatchObject({ status: 200, id: s.ctx.companyId, state: 'active', plan: 'Basique', interval: 'month', region: 'UEMOA', nextPlan: null, deletionRequestedAt: null, closedAt: null });
      expect(c.invoices).toEqual([{
        id: invoice.id, number: expect.stringMatching(/^JBL-/), status: 'paid', kind: 'start', plan: 'Basique', interval: 'month', amount: '9840', currency: 'XOF',
        createdAt: expect.any(String), paidAt: expect.any(String), periodStart: expect.any(String), periodEnd: expect.any(String), lastPayment: null, toReview: false,
      }]);
      expect(c.events.length).toBeGreaterThan(0);
      expect(Object.keys(c.events[0]).sort()).toEqual(['at', 'fromPlan', 'id', 'toPlan', 'type']);
      const text = JSON.stringify(c);
      for (const secret of [email, 'Prénomsecret', 'Nomsecret', 'Amina', 'Secretnom', s.ctx.userId]) expect(text).not.toContain(secret);
      expect(Object.keys(c).filter((k) => /employ|people|email|owner|user/i.test(k))).toEqual([]);
    });
    it('demande de paiement dépassée, suppression prévue puis annulée', async () => {
      const s = await named(`Sursis ${uniq()}`);
      const plan = (await t.get('/subscription/plans', s)).body.plans.find((p: { code: string }) => p.code === 'starter');
      await t.post('/subscription/change', s, { planId: plan.id, interval: 'month' });
      await asOwner("update billing.invoice set expires_at = now() - interval '1 hour' where company_id = $1", [s.ctx.companyId]);
      expect((await read(`/companies/${s.ctx.companyId}`)).invoices).toMatchObject([{ status: 'expired', paidAt: null }]);
      await askDeletion(s);
      const c = await read(`/companies/${s.ctx.companyId}`);
      expect((new Date(c.deletionAt).getTime() - new Date(c.deletionRequestedAt).getTime()) / DAY).toBeCloseTo(30, 0);
    });
    it('supprimée après avoir payé : nom et factures seulement ; jamais payée : plus rien', async () => {
      const paid = await named(`Fermée ${uniq()}`), free = await named(`Effacée ${uniq()}`);
      await subscribe(paid);
      await purge(paid);
      await purge(free);
      expect(await read(`/companies/${paid.ctx.companyId}`)).toMatchObject({ state: 'closed', deletionAt: null, closedAt: expect.any(String), invoices: [{ status: 'paid' }] });
      expect(await read(`/companies/${free.ctx.companyId}`)).toMatchObject({ status: 404, code: 'not_found' });
    });
    it('identifiant faux ou inconnu', async () => {
      expect((await read('/companies/x')).status).toBe(400);
      expect((await read('/companies/00000000-0000-4000-8000-000000000000')).status).toBe(404);
    });
  });

  describe('tableau de bord', () => {
    const now = new Date();
    const monthOf = (d: Date) => d.toISOString().slice(0, 7);
    const back = (n: number) => monthOf(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - n, 1)));
    const at = (growth: Month[], month: string) => growth.find((m) => m.month === month)!;

    it('douze mois, du plus ancien au plus récent, y compris les mois vides', async () => {
      const o = await read('/overview');
      expect(o.status).toBe(200);
      expect(o.growth.map((m: Month) => m.month)).toEqual(Array.from({ length: 12 }, (_, i) => back(11 - i)));
      expect(Object.keys(o).filter((k) => k !== 'status').sort()).toEqual(['cancellations', 'deletions', 'growth', 'paymentsToReview', 'revenue', 'states', 'trialsConverted', 'trialsEnded', 'trialsEnding'].sort());
    });

    it('inscriptions, clients, départs et suppressions du mois', async () => {
      const before = await read('/overview');
      const paying = await named('Client'), gone = await named('Partie'), erased = await named('Effacée'), closed = await named('Fermée');
      await subscribe(paying);
      await t.setSubscription(gone, 'active', inDays(-90), inDays(-70), inDays(-63));
      await subscribe(closed);
      await purge(erased);
      await purge(closed);
      const after = await read('/overview');
      const plus = (month: string) => {
        const [a, b] = [at(before.growth, month), at(after.growth, month)];
        return { signups: b.signups - a.signups, customers: b.customers - a.customers, departures: b.departures - a.departures, deletions: b.deletions - a.deletions };
      };
      // Les quatre restent comptées comme inscrites, même celle dont il ne reste aucune ligne.
      expect(plus(back(0))).toEqual({ signups: 4, customers: 3, departures: 1, deletions: 2 });
      const left = monthOf(inDays(-63));
      expect(plus(left)).toEqual({ signups: 0, customers: 0, departures: 1, deletions: 0 });

      // Elle revient : elle n'est plus partie.
      await t.setSubscription(gone, 'active', inDays(-90), inDays(20), inDays(27));
      expect(at((await read('/overview')).growth, left).departures).toBe(at(before.growth, left).departures);
    });

    it('revenus par devise, jamais additionnés ; une facture offerte ne compte pas', async () => {
      const amount = async (currency: string) => {
        const line = (await read('/overview')).revenue.find((r: { month: string; currency: string }) => r.month === back(0) && r.currency === currency);
        return line ? [Number(line.amount), line.payments] : [0, 0];
      };
      const [xof, eur] = [await amount('XOF'), await amount('EUR')];
      await subscribe(await named('Payeur'), 'starter');
      await subscribe(await named('Payeur 2'), 'business');
      const abroad = await named('Paris');
      await asOwner("update platform.company set country_code = 'FR' where id = $1", [abroad.ctx.companyId]);
      await subscribe(abroad, 'starter');
      expect(await amount('XOF')).toEqual([xof[0] + 9840 + 19_680, xof[1] + 2]);
      expect(await amount('EUR')).toEqual([eur[0] + 15, eur[1] + 1]);
    });

    it('essais qui se terminent, essais convertis, résiliations et suppressions prévues', async () => {
      const before = await read('/overview');
      const soon = await named('Bientôt'), lost = await named('Perdu'), won = await named('Gagné'), leaving = await named('Résiliée'), planned = await named('Prévue');
      await t.setSubscription(soon, 'trialing', inDays(3));
      await t.setSubscription(lost, 'trialing', inDays(-3));
      await t.setSubscription(won, 'active', inDays(-3), inDays(25));
      await subscribe(leaving);
      expect((await t.post('/subscription/cancel', leaving)).status).toBe(204);
      await askDeletion(planned);
      const after = await read('/overview');
      const plus = (k: string) => after[k] - before[k];
      expect(['trialsEnding', 'trialsEnded', 'trialsConverted', 'cancellations', 'deletions'].map(plus)).toEqual([1, 2, 1, 1, 1]);
      expect((after.states.expired ?? 0) - (before.states.expired ?? 0)).toBe(1);
      expect((after.states.active ?? 0) - (before.states.active ?? 0)).toBe(2);
    });
  });

  it('la base refuse ces fonctions au code des entreprises, et le relevé des inscriptions à tous', async () => {
    const s = await t.registerCompany();
    const denied = (q: Promise<unknown>) => expect(q).rejects.toMatchObject({ code: '42501' });
    await denied(t.db.withContext(s.ctx, (trx) => sql`select * from billing.admin_companies(null, null, null, 10)`.execute(trx)));
    await denied(t.db.withContext(s.ctx, (trx) => sql`select * from billing.admin_situation()`.execute(trx)));
    await denied(t.db.withContext(s.ctx, (trx) => sql`select * from billing.admin_revenue(12)`.execute(trx)));
    await denied(t.db.withContext(s.ctx, (trx) => sql`select * from platform.growth_event`.execute(trx)));
    await denied(t.db.withAdmin((trx) => sql`select * from platform.growth_event`.execute(trx)));
    await denied(t.db.withAdmin((trx) => sql`select * from billing.admin_subscriptions()`.execute(trx)));
    for (const table of [sql`platform.company`, sql`billing.subscription`]) expect((await t.db.withAdmin((trx) => sql`select 1 from ${table}`.execute(trx))).rows).toEqual([]);
    const columns = await asOwner<{ name: string }>("select column_name as name from information_schema.columns where table_schema = 'platform' and table_name = 'growth_event' order by 1");
    expect(columns.map((c) => c.name)).toEqual(['at', 'id', 'kind']);
  });
});
