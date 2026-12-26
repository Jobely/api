import { createHmac, randomUUID } from 'crypto';
import { createServer, IncomingMessage, Server } from 'http';
import type { AddressInfo } from 'net';
import { asOwner, createTestApp, Session, TestApp } from './helpers';
import { loadEnv } from '../src/config/env';
import { FedaPayProvider } from '../src/payments/fedapay-provider';

const KEY = 'sk_sandbox_cle-de-test';
const SECRET = 'wh_sandbox_secret-de-test';
type Tx = { id: number; status: string; amount: number; merchant_reference: string | null; currency_id: number };

/** Faux serveur FedaPay : mêmes chemins et enveloppes que le SDK officiel. Aucun appel réel. */
class FakeFedaPay {
  readonly transactions = new Map<number, Tx>();
  readonly calls: { route: string; auth?: string; body: Record<string, unknown> }[] = [];
  override: { status: number; body: string } | null = null;
  private server!: Server;
  url = '';

  async start() {
    this.server = createServer(async (req, res) => {
      const body = await read(req);
      this.calls.push({ route: `${req.method} ${req.url}`, auth: req.headers.authorization, body });
      const send = (status: number, value: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(typeof value === 'string' ? value : JSON.stringify(value)); };
      if (this.override) return send(this.override.status, this.override.body);
      if (req.headers.authorization !== `Bearer ${KEY}`) return send(401, { message: 'Erreur d\'authentification.', errors: {}, model: null });
      const [, kind, id, action] = /^\/v1\/(\w+)(?:\/(\d+))?(?:\/(\w+))?$/.exec(req.url!) ?? [];
      if (kind === 'currencies') return send(200, { 'v1/currency': { id: Number(id), klass: 'v1/currency', iso: id === '1' ? 'XOF' : 'GNF' } });
      if (req.method === 'POST' && !id) {
        const tx: Tx = { id: 100 + this.transactions.size, status: 'pending', amount: body.amount as number, merchant_reference: body.merchant_reference as string, currency_id: 1 };
        this.transactions.set(tx.id, tx);
        return send(200, { 'v1/transaction': { klass: 'v1/transaction', ...tx } });
      }
      const tx = this.transactions.get(Number(id));
      if (!tx) return send(404, { message: 'introuvable' });
      return send(200, action === 'token' ? { token: 'jeton', url: `https://sandbox-process.fedapay.com/${id}` } : { 'v1/transaction': { klass: 'v1/transaction', ...tx } });
    });
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }
  stop() { return new Promise((r) => this.server.close(r)); }
}
async function read(req: IncomingMessage) {
  let raw = '';
  for await (const c of req) raw += c;
  return raw ? JSON.parse(raw) : {};
}
const sign = (body: string, secret = SECRET, at = Math.floor(Date.now() / 1000)) => `t=${at},s=${createHmac('sha256', secret).update(`${at}.${body}`).digest('hex')}`;

describe('FedaPay', () => {
  const fake = new FakeFedaPay();
  let t: TestApp;
  let owner: Session;
  const saved = { ...process.env };
  beforeAll(async () => {
    await fake.start();
    Object.assign(process.env, { PAYMENT_PROVIDER: 'fedapay', FEDAPAY_SECRET_KEY: KEY, FEDAPAY_WEBHOOK_SECRET: SECRET, FEDAPAY_API_URL: fake.url });
    t = await createTestApp();
  });
  beforeEach(async () => { owner = await t.registerCompany(); fake.calls.length = 0; });
  afterEach(() => { fake.override = null; });
  afterAll(async () => { await t.app.close(); await fake.stop(); process.env = saved; });

  const result = (r: { status: number; body: { code?: string } }) => [r.status, r.body.code];
  const invoice = async (interval = 'month') => {
    const { plans } = (await t.get('/subscription/plans', owner)).body;
    const planId = plans.find((p: { code: string }) => p.code === 'starter').id;
    return (await t.post('/subscription/change', owner, { planId, interval })).body.invoice.id as string;
  };
  const pay = (id: string) => t.post(`/subscription/invoices/${id}/pay`, owner);
  const refresh = async (id: string) => (await t.post(`/subscription/invoices/${id}/refresh`, owner)).body;
  const state = async () => (await t.get('/subscription', owner)).body.state;
  const last = () => [...fake.transactions.values()].pop()!;
  const hook = (event: object, signature?: string) => {
    const body = JSON.stringify(event);
    return t.http.post('/payments/webhooks/fedapay').set('content-type', 'application/json').set('x-fedapay-signature', signature ?? sign(body)).send(body);
  };

  it('parcours complet : transaction, page hébergée, webhook signé, abonnement actif', async () => {
    expect((await t.get('/subscription/plans', owner)).body.paymentMethods).toEqual(['mobile_money']); // pas de carte
    const id = await invoice('year');
    const r = await pay(id);
    expect([r.status, r.body.url]).toEqual([200, `https://sandbox-process.fedapay.com/${last().id}`]);
    const [create, token] = fake.calls;
    expect(create).toMatchObject({ route: 'POST /v1/transactions', auth: `Bearer ${KEY}`, body: { amount: 106272, currency: { iso: 'XOF' }, description: 'Jobely Basique' } });
    expect(Object.keys(create.body).sort()).toEqual(['amount', 'currency', 'description', 'merchant_reference']); // aucune donnée personnelle
    expect(token.route).toBe(`POST /v1/transactions/${last().id}/token`);
    expect(await state()).toBe('trialing');
    last().status = 'approved';
    expect((await hook({ id: 9, name: 'transaction.approved', entity: { id: last().id } })).status).toBe(200);
    expect(await state()).toBe('active');
  });

  it('retour sur le site : adresse donnée à FedaPay, sans aucun paramètre', async () => {
    const id = await invoice();
    await t.post(`/subscription/invoices/${id}/pay`, owner, { returnTo: 'web' });
    expect(fake.calls[0].body).toMatchObject({ callback_url: `https://web.demo.test/subscription/return/${id}` });
  });

  it('sans webhook (développement local) : la relecture suffit ; refus puis succès de la même transaction', async () => {
    const id = await invoice();
    await pay(id);
    expect((await refresh(id)).status).toBe('open');
    last().status = 'declined';
    expect(await refresh(id)).toMatchObject({ status: 'open', lastPayment: 'failed' });
    last().status = 'approved';
    expect(await refresh(id)).toMatchObject({ status: 'paid', lastPayment: 'succeeded' });
    expect(await state()).toBe('active');
  });

  it.each([['pending', 'open'], ['canceled', 'open'], ['expired', 'open'], ['refunded', 'open'], ['statut-inconnu', 'open'], ['transferred', 'paid']])(
    'statut %s : facture %s', async (status, expected) => {
      const id = await invoice();
      await pay(id);
      last().status = status;
      expect((await refresh(id)).status).toBe(expected);
    });

  it('montant ou devise inexacts : signalés, rien n\'est activé', async () => {
    for (const over of [{ amount: 1 }, { currency_id: 2 }]) {
      const id = await invoice();
      await pay(id);
      Object.assign(last(), { status: 'approved' }, over);
      await refresh(id);
      expect(await state()).toBe('trialing');
      expect(await asOwner('select review_reason from billing.payment_attempt where invoice_id = $1', [id])).toEqual([{ review_reason: 'amount_mismatch' }]);
      owner = await t.registerCompany();
    }
  });

  it('webhook : signature fausse, périmée, absente ou d\'un autre secret refusée ; un faux succès n\'active rien', async () => {
    const id = await invoice();
    await pay(id);
    const event = { id: 1, name: 'transaction.approved', entity: { id: last().id } };
    const body = JSON.stringify(event);
    const now = Math.floor(Date.now() / 1000);
    last().status = 'approved';
    for (const s of ['', 't=1', 's=00', sign(body, 'autre'), sign(body, SECRET, now - 301), sign(`${body} `), `t=${now},s=`]) {
      expect(result(await hook(event, s))).toEqual([400, 'invalid_signature']);
    }
    expect(await state()).toBe('trialing');
    last().status = 'pending';
    expect((await hook(event)).status).toBe(200);
    expect(await state()).toBe('trialing');
  });

  it('webhook : les événements sans rapport sont acquittés (FedaPay coupe un webhook qui échoue)', async () => {
    fake.transactions.set(7, { id: 7, status: 'approved', amount: 10, merchant_reference: 'CMD-1', currency_id: 1 });
    fake.transactions.set(8, { id: 8, status: 'approved', amount: 10, merchant_reference: randomUUID(), currency_id: 1 });
    for (const e of [
      { id: 2, name: 'customer.created', entity: { id: 3 } }, { id: 3, name: 'transaction.approved', entity: { id: 99999 } },
      { id: 4, name: 'transaction.approved', entity: { id: 7 } }, { id: 5, name: 'transaction.approved', entity: { id: 8 } },
      { 'v1/event': { id: 6, type: 'transaction.approved', object_id: 7 } }, {},
    ]) expect((await hook(e)).status).toBe(200);
  });

  it('pannes, clé refusée, réponse inattendue : 502 sans rien activer, puis nouvel essai possible', async () => {
    const id = await invoice();
    for (const o of [{ status: 500, body: '' }, { status: 401, body: '{}' }, { status: 200, body: 'pas du json' }, { status: 200, body: '{}' }]) {
      fake.override = o;
      expect(result(await pay(id))).toEqual([502, 'payment_provider_unavailable']);
    }
    fake.override = null;
    expect((await pay(id)).status).toBe(200);
  });

  it('entreprise facturée en euros : paiement indisponible annoncé, aucune tentative créée', async () => {
    await asOwner("update platform.company set country_code = 'FR' where id = $1", [owner.ctx.companyId]);
    expect((await t.get('/subscription/plans', owner)).body.paymentMethods).toEqual([]);
    const id = await invoice();
    expect(result(await pay(id))).toEqual([503, 'payment_not_configured']);
    expect(await asOwner('select 1 from billing.payment_attempt where invoice_id = $1', [id])).toHaveLength(0);
    expect(fake.calls).toEqual([]);
  });

  it('les erreurs ne contiennent jamais la clé', async () => {
    const p = new FedaPayProvider({ secretKey: KEY, apiUrl: 'http://127.0.0.1:1' });
    const error = await p.fetchPayment('1').catch((e: Error) => e);
    expect(String(error)).toContain('injoignable');
    expect(JSON.stringify(error, Object.getOwnPropertyNames(error))).not.toContain(KEY);
    expect(p.parseWebhook(Buffer.from('{}'), { 'x-fedapay-signature': sign('{}', '') })).toBeNull(); // sans secret : tout est refusé
  });

  it('configuration : argent réel en production seulement, bac à sable partout ailleurs', () => {
    const current = { ...process.env };
    const env = (over: Record<string, string>) => { Object.assign(process.env, over); try { return loadEnv(); } finally { process.env = { ...current }; } };
    expect(() => env({ FEDAPAY_SECRET_KEY: '' })).toThrow('FEDAPAY_SECRET_KEY');
    expect(() => env({ FEDAPAY_SECRET_KEY: 'pk_sandbox_publique' })).toThrow('sk_sandbox hors production');
    expect(() => env({ FEDAPAY_SECRET_KEY: 'sk_live_x' })).toThrow('sk_sandbox hors production');
    expect(() => env({ NODE_ENV: 'production' })).toThrow('sk_live en production');
    expect(() => env({ NODE_ENV: 'production', FEDAPAY_SECRET_KEY: 'sk_live_x', FEDAPAY_WEBHOOK_SECRET: '' })).toThrow('FEDAPAY_WEBHOOK_SECRET');
    // FEDAPAY_API_URL (tests) est sans effet en production.
    expect(env({ NODE_ENV: 'production', FEDAPAY_SECRET_KEY: 'sk_live_x' }).fedapay!.apiUrl).toBe('https://api.fedapay.com');
    expect(env({ FEDAPAY_API_URL: '' }).fedapay!.apiUrl).toBe('https://sandbox-api.fedapay.com');
  });
});
