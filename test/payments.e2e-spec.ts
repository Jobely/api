import { AGREED, asOwner, createTestApp, Session, TestApp, uniq } from './helpers';
import { loadEnv } from '../src/config/env';
import { PaymentProvider } from '../src/payments/payment-provider';
import { TestPaymentProvider } from '../src/payments/test-payment-provider';

describe('Offres et paiements', () => {
  let t: TestApp;
  let owner: Session;
  let provider: TestPaymentProvider;
  beforeAll(async () => { t = await createTestApp(); provider = t.app.get(PaymentProvider); });
  beforeEach(async () => { owner = await t.registerCompany(); });
  afterEach(() => jest.restoreAllMocks());
  afterAll(async () => { await t.app.close(); });

  const result = (r: { status: number; body: { code?: string } }) => [r.status, r.body.code];
  const plans = async (s = owner) => (await t.get('/subscription/plans', s)).body;
  const planId = async (code: string) => (await plans()).plans.find((p: { code: string }) => p.code === code).id;
  const invoice = async (code = 'starter', s = owner) =>
    (await t.post('/subscription/change', s, { planId: await planId(code), interval: 'month' })).body.invoice;
  const pay = (id: string, s = owner) => t.post(`/subscription/invoices/${id}/pay`, s);
  const read = async (id: string) => (await t.get(`/subscription/invoices/${id}`, owner)).body;
  const state = async () => (await t.get('/subscription', owner)).body.state;
  const pathOf = (url: string) => new URL(url).pathname;
  const choose = (url: string, outcome: string) => t.http.post(`${pathOf(url)}/${outcome}`);

  it('offres de lancement : 15 / 30 / 50 € pour 10 / 50 / 100 collaborateurs, 12 mois à -10 %, l\'équivalent en FCFA, et une offre sur demande', async () => {
    const summary = async () => (await plans()).plans.filter((p: { code: string }) => ['starter', 'business', 'professional', 'enterprise'].includes(p.code))
      .map((p: { name: string; entitlements: { max_employees: number }; prices: { interval: string; amount: string; currency: string }[] }) =>
        [p.name, p.entitlements.max_employees, p.prices.map((x) => `${x.amount} ${x.currency}/${x.interval}`).join()]);
    expect(await summary()).toEqual([
      ['Basique', 10, '9840 XOF/month,106272 XOF/year'], ['Startup', 50, '19680 XOF/month,212544 XOF/year'],
      ['Max', 100, '32800 XOF/month,354240 XOF/year'], ['Sur mesure', null, '']]);
    expect(await plans()).toMatchObject({ available: true, trialDays: 14, paymentMethods: ['card', 'mobile_money'] });
    await asOwner("update platform.company set country_code = 'FR' where id = $1", [owner.ctx.companyId]);
    expect(await summary()).toEqual([
      ['Basique', 10, '15.00 EUR/month,162.00 EUR/year'], ['Startup', 50, '30.00 EUR/month,324.00 EUR/year'],
      ['Max', 100, '50.00 EUR/month,540.00 EUR/year'], ['Sur mesure', null, '']]);
  });

  it('parcours complet : page de test, webhook signé, abonnement actif', async () => {
    const i = await invoice();
    const p = await pay(i.id);
    expect(p.status).toBe(200);
    expect(p.body.url).toMatch(/^http:\/\/api\.demo\.test\/payments\/test\/test_/);
    expect((await t.http.get(pathOf(p.body.url))).text).toContain('aucun argent');
    expect(await state()).toBe('trialing'); // ouvrir la page n'active rien
    expect((await choose(p.body.url, 'succeeded')).status).toBe(200);
    expect(await read(i.id)).toMatchObject({ status: 'paid', lastPayment: 'succeeded' });
    expect(await state()).toBe('active');
    expect((await choose(p.body.url, 'succeeded')).status).toBe(404); // une seule fois
    expect(result(await pay(i.id))).toEqual([409, 'invoice_not_payable']);
  });

  it('retour sur le site : adresse de la configuration, jamais de la demande ; l\'application n\'en a pas', async () => {
    const i = await invoice();
    const web = (body: object) => t.post(`/subscription/invoices/${i.id}/pay`, owner, body);
    for (const returnTo of ['https://pirate.test', 'app', { url: 'x' }]) expect(result(await web({ returnTo }))).toEqual([400, 'validation_error']);
    expect((await web({ returnUrl: 'https://pirate.test' })).status).toBe(400);
    const first = (await web({ returnTo: 'web' })).body.url;
    expect((await choose(first, 'failed')).text).toContain(`href="https://web.demo.test/subscription/return/${i.id}"`);
    const second = (await pay(i.id)).body.url; // application : aucune adresse
    expect((await choose(second, 'succeeded')).text).not.toContain('href');
  });

  it('refus : rien n\'est activé ; un nouvel essai ouvre une nouvelle page', async () => {
    const i = await invoice();
    const first = (await pay(i.id)).body.url;
    await choose(first, 'failed');
    expect(await read(i.id)).toMatchObject({ status: 'open', lastPayment: 'failed' });
    expect(await state()).toBe('trialing');
    const second = (await pay(i.id)).body.url;
    expect(second).not.toBe(first);
    await choose(second, 'succeeded');
    expect(await state()).toBe('active');
  });

  it('reprise : la même page est rendue ; double clic : une seule page ouverte', async () => {
    const i = await invoice();
    const real = provider.createCheckout.bind(provider);
    const spy = jest.spyOn(provider, 'createCheckout').mockImplementation(async (r) => { await new Promise((x) => setTimeout(x, 150)); return real(r); });
    const rs = await Promise.all([pay(i.id), pay(i.id), pay(i.id)]);
    expect(rs.map((r) => r.status).sort()).toEqual([200, 409, 409]);
    expect((await pay(i.id)).body.url).toBe(rs.find((r) => r.status === 200)!.body.url);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('webhook perdu : « refresh » relit le paiement et active', async () => {
    const i = await invoice();
    const { url } = (await pay(i.id)).body;
    expect((await t.post(`/subscription/invoices/${i.id}/refresh`, owner)).body.status).toBe('open');
    provider.complete(url.split('/').pop()!, 'succeeded'); // le webhook n'arrive jamais
    expect((await t.post(`/subscription/invoices/${i.id}/refresh`, owner)).body).toMatchObject({ status: 'paid' });
    expect(await state()).toBe('active');
  });

  it('webhook : signature exigée ; rejeu et simultanéité sans effet ; prestataire inconnu refusé', async () => {
    const i = await invoice();
    const id = (await pay(i.id)).body.url.split('/').pop()!;
    const hook = provider.complete(id, 'succeeded')!;
    const send = (body: string, signature?: string, name = 'test') => t.http.post(`/payments/webhooks/${name}`)
      .set('content-type', 'application/json').set('x-test-signature', signature ?? '').send(body);
    const signature = String(hook.headers['x-test-signature']);
    expect(result(await send(hook.body.toString()))).toEqual([400, 'invalid_signature']);
    expect(result(await send(hook.body.toString().replace('succeeded', 'failed'), signature))).toEqual([400, 'invalid_signature']);
    expect((await send(hook.body.toString(), signature, 'fedapay')).status).toBe(404);
    expect(await state()).toBe('trialing');
    const rs = await Promise.all([1, 2, 3].map(() => send(hook.body.toString(), signature)));
    expect(rs.map((r) => r.status)).toEqual([200, 200, 200]);
    expect(await asOwner('select 1 from billing.paid_period where company_id = $1', [owner.ctx.companyId])).toHaveLength(1);
    expect(await asOwner('select 1 from billing.psp_event where payload->>\'paymentId\' = $1', [id])).toHaveLength(1);
    // Un rejeu n'est pas un double paiement : rien à traiter à la main.
    expect(await asOwner('select needs_review from billing.payment_attempt where invoice_id = $1', [i.id])).toEqual([{ needs_review: false }]);
  });

  it('un webhook qui annonce un succès ne suffit pas : c\'est l\'état relu qui compte', async () => {
    const i = await invoice();
    const id = (await pay(i.id)).body.url.split('/').pop()!;
    const real = (await provider.fetchPayment(id))!;
    const hook = provider.complete(id, 'succeeded')!;
    jest.spyOn(provider, 'fetchPayment').mockResolvedValue({ ...real, status: 'pending' });
    await t.http.post('/payments/webhooks/test').set('content-type', 'application/json').set('x-test-signature', String(hook.headers['x-test-signature'])).send(hook.body.toString());
    expect(await state()).toBe('trialing');
  });

  it.each([
    ['montant inexact', { amountMinor: 1 }, 'amount_mismatch'], ['devise inexacte', { currency: 'EUR' }, 'amount_mismatch'],
  ])('%s : argent signalé, abonnement non activé', async (_n, over, reason) => {
    const i = await invoice();
    const id = (await pay(i.id)).body.url.split('/').pop()!;
    const real = (await provider.fetchPayment(id))!;
    jest.spyOn(provider, 'fetchPayment').mockResolvedValue({ ...real, status: 'succeeded', ...over });
    await t.post(`/subscription/invoices/${i.id}/refresh`, owner);
    expect(await state()).toBe('trialing');
    expect(await asOwner('select needs_review, review_reason from billing.payment_attempt where invoice_id = $1', [i.id]))
      .toEqual([{ needs_review: true, review_reason: reason }]);
  });

  it('paiement d\'une demande remplacée, puis double paiement : signalés à l\'admin, jamais perdus', async () => {
    const old = await invoice('starter');
    const oldPage = (await pay(old.id)).body.url;
    const current = await invoice('business'); // remplace la première demande
    await choose(oldPage, 'succeeded');
    expect(await state()).toBe('trialing');
    await choose((await pay(current.id)).body.url, 'succeeded');
    expect(await state()).toBe('active');
    const rows = await asOwner<{ reason: string; invoiceId: string }>('select reason, "invoiceId" from billing.payments_to_review() where "invoiceId" = $1', [old.id]);
    expect(rows).toEqual([{ reason: 'invoice_replaced', invoiceId: old.id }]);
  });

  it('deux paiements réussis pour la même facture : le second est signalé comme déjà payé, une seule période', async () => {
    const i = await invoice();
    const first = (await pay(i.id)).body.url;
    const firstPaid = { ...(await provider.fetchPayment(first.split('/').pop()!))!, status: 'succeeded' as const };
    await choose(first, 'failed');
    await choose((await pay(i.id)).body.url, 'succeeded');
    jest.spyOn(provider, 'fetchPayment').mockResolvedValue(firstPaid); // confirmation tardive du premier
    await t.post(`/subscription/invoices/${i.id}/refresh`, owner);
    expect(await asOwner('select review_reason from billing.payment_attempt where invoice_id = $1 and needs_review', [i.id])).toEqual([{ review_reason: 'already_paid' }]);
    expect(await asOwner('select 1 from billing.paid_period where company_id = $1', [owner.ctx.companyId])).toHaveLength(1);
  });

  it('un paiement confirmé tardivement est reconnu avant d\'en proposer un second', async () => {
    const i = await invoice();
    provider.complete((await pay(i.id)).body.url.split('/').pop()!, 'succeeded'); // webhook perdu
    expect(result(await pay(i.id))).toEqual([409, 'invoice_not_payable']);
    expect(await state()).toBe('active');
    expect(await asOwner('select 1 from billing.payment_attempt where invoice_id = $1', [i.id])).toHaveLength(1);
  });

  it('prestataire en panne : 502, rien n\'est activé, nouvel essai possible', async () => {
    const i = await invoice();
    jest.spyOn(provider, 'createCheckout').mockRejectedValueOnce(new Error('panne simulée'));
    expect(result(await pay(i.id))).toEqual([502, 'payment_provider_unavailable']);
    expect((await pay(i.id)).status).toBe(200);
  });

  it('droits : employé refusé, facture d\'une autre entreprise introuvable, entreprise bloquée autorisée', async () => {
    const i = await invoice();
    const employee = await t.addMember(owner, 'employee');
    const other = await t.registerCompany();
    expect((await t.http.post(`/subscription/invoices/${i.id}/pay`)).status).toBe(401);
    expect(result(await pay(i.id, employee))).toEqual([403, 'permission_denied']);
    expect(result(await pay(i.id, other))).toEqual([409, 'invoice_not_payable']);
    expect(result(await t.post(`/subscription/invoices/${i.id}/refresh`, other))).toEqual([404, 'not_found']);
    await t.setSubscription(owner, 'trialing', new Date(Date.now() - 1000));
    expect((await pay(i.id)).status).toBe(200);
  });

  it.each([
    ["select billing.record_payment('test', null, null, gen_random_uuid(), 'x', 'succeeded', 0, 'XOF')"],
    ['update billing.payment_attempt set status = \'succeeded\''], ['select * from billing.payments_to_review()'],
  ])('la base interdit au code client : %s', async (query) => {
    const { sql } = await import('kysely');
    await expect(t.db.withContext(owner.ctx, (trx) => sql.raw(query).execute(trx))).rejects.toMatchObject({ code: '42501' });
    if (!query.includes('record_payment')) await expect(t.db.withBilling((trx) => sql.raw(query).execute(trx))).rejects.toMatchObject({ code: '42501' });
  });
  it('le rôle de paiement ne voit aucune donnée et ne peut pas régler une facture directement', async () => {
    const { sql } = await import('kysely');
    for (const q of ['select 1 from hr.employee', 'select 1 from billing.invoice', 'select 1 from platform.company', "select billing.settle_invoice(gen_random_uuid(), 0, 'XOF')"]) {
      await expect(t.db.withBilling((trx) => sql.raw(q).execute(trx))).rejects.toMatchObject({ code: '42501' });
    }
  });

  it('configuration : le prestataire de test est interdit en production ; sans prestataire, 503', async () => {
    const saved = { ...process.env };
    const env = (over: Record<string, string>) => { Object.assign(process.env, over); try { return loadEnv(); } finally { process.env = { ...saved }; } };
    expect(() => env({ NODE_ENV: 'production' })).toThrow('interdit en production');
    expect(() => env({ PAYMENT_PROVIDER: 'inconnu' })).toThrow('inconnu');
    expect(() => env({ PUBLIC_API_URL: '' })).toThrow('PUBLIC_API_URL');
    for (const v of ['web.test', 'https://web.test/', 'https://web.test/x', 'jobely://web']) expect(() => env({ WEB_APP_URL: v })).toThrow('WEB_APP_URL');
    expect(() => env({ NODE_ENV: 'production', PAYMENT_PROVIDER: 'none', WEB_APP_URL: 'http://web.test' })).toThrow('WEB_APP_URL');
    expect(env({ WEB_APP_URL: '' }).webAppUrl).toBeUndefined();
    process.env.PAYMENT_PROVIDER = 'none';
    const off = await createTestApp();
    process.env.PAYMENT_PROVIDER = 'test';
    const s = await off.registerCompany();
    expect((await off.get('/subscription/plans', s)).body.paymentMethods).toEqual([]);
    const i = (await off.post('/subscription/change', s, { planId: await planId('starter'), interval: 'month' })).body.invoice;
    expect(result(await off.post(`/subscription/invoices/${i.id}/pay`, s))).toEqual([503, 'payment_not_configured']);
    expect((await off.http.get('/payments/test/x')).status).toBe(404);
    expect((await off.http.post('/payments/webhooks/none').send({})).status).toBe(404);
    await off.app.close();
  });

  it('contact : adresse issue de la configuration, 503 sans elle', async () => {
    expect((await t.http.get('/reference/contact')).body).toEqual({ email: 'contact@demo.test' });
    const saved = process.env.CONTACT_EMAIL;
    process.env.CONTACT_EMAIL = 'pas une adresse';
    expect(() => loadEnv()).toThrow('CONTACT_EMAIL');
    process.env.CONTACT_EMAIL = '';
    const off = await createTestApp();
    process.env.CONTACT_EMAIL = saved;
    expect(result(await off.http.get('/reference/contact'))).toEqual([503, 'contact_not_configured']);
    await off.app.close();
  });

  it('politique de confidentialité : publique, en français et en anglais, mêmes sections', async () => {
    const fr = (await t.http.get('/legal/privacy-policy')).body;
    const en = (await t.http.get('/legal/privacy-policy?lang=en')).body;
    expect(fr.sections.length).toBe(en.sections.length);
    expect([fr.version, fr.lastUpdated]).toEqual([en.version, en.lastUpdated]);
    expect(fr.summary).not.toBe(en.summary);
  });

  it('pays proposés à l\'inscription : public, traduit, fuseaux et devise acceptés par l\'inscription', async () => {
    const { items } = (await t.http.get('/reference/countries')).body;
    expect(items.length).toBeGreaterThan(50);
    expect(items.find((c: { code: string }) => c.code === 'TG')).toMatchObject({ name: 'Togo', currency: 'XOF' });
    expect((await t.http.get('/reference/countries?lang=en')).body.items.find((c: { code: string }) => c.code === 'DE').name).toBe('Germany');
    const known = (await asOwner<{ code: string }>('select code from billing.currency')).map((c) => c.code);
    for (const c of items) {
      expect(known).toContain(c.currency);
      expect(c.timeZones.length).toBeGreaterThan(0);
      for (const z of c.timeZones) expect(() => new Intl.DateTimeFormat('fr', { timeZone: z })).not.toThrow();
    }
    const togo = items.find((c: { code: string }) => c.code === 'TG');
    const r = await t.http.post('/auth/register-company').send({
      legalName: 'Mobile SARL', displayName: 'Mobile', countryCode: togo.code, currency: togo.currency, timezone: togo.timeZones[0],
      ownerFirstName: 'A', ownerLastName: 'B', email: `m${uniq()}@demo.test`, password: 'Motdepasse-Solide-2026', ...AGREED });
    expect(r.status).toBe(201);
  });
});
