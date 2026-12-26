import { createHmac, timingSafeEqual } from 'crypto';
import { Logger } from '@nestjs/common';
import type { IncomingHttpHeaders } from 'http';
import { Checkout, CheckoutRequest, PaymentMethod, PaymentProvider, ProviderPayment, WebhookEvent } from './payment-provider';

const TIMEOUT_MS = 10_000;
const PAGE_LIFETIME_MS = 23 * 3_600_000; // FedaPay fait expirer une transaction non payée après 24 h
const SIGNATURE_TOLERANCE_S = 300; // valeur du SDK officiel
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

type Json = Record<string, unknown>;
export interface FedaPayConfig { secretKey: string; webhookSecret?: string; apiUrl: string }

/**
 * FedaPay (https://docs.fedapay.com) : mobile money, en francs CFA (XOF) uniquement.
 * Les formats de réponse et de signature suivent le SDK officiel fedapay-node.
 */
export class FedaPayProvider extends PaymentProvider {
  readonly name = 'fedapay';
  // La carte n'est pas proposée sur la page de notre compte (constaté le 24/12/2026) : ne pas l'annoncer.
  readonly methods: readonly PaymentMethod[] = ['mobile_money'];
  private readonly logger = new Logger(FedaPayProvider.name);
  private readonly currencies = new Map<number, string>();

  constructor(private readonly config: FedaPayConfig) { super(); }

  override supportsCurrency(currency: string): boolean { return currency === 'XOF'; }

  async createCheckout(r: CheckoutRequest): Promise<Checkout> {
    // Le XOF n'a pas de décimales : la plus petite unité est le franc, comme chez FedaPay.
    if (!this.supportsCurrency(r.currency)) throw new Error(`Devise non prise en charge par FedaPay : ${r.currency}`);
    const created = await this.call('POST', '/transactions', {
      description: r.description, amount: r.amountMinor, currency: { iso: r.currency }, merchant_reference: r.reference,
      ...(r.returnUrl ? { callback_url: r.returnUrl } : {}), // FedaPay y ajoute « id » et « status », que rien ne lit
    });
    const id = unwrap(created, 'transaction')?.id;
    if (typeof id !== 'number') throw new Error('Réponse FedaPay inattendue (transaction).');
    const token = await this.call('POST', `/transactions/${id}/token`);
    if (typeof token?.url !== 'string') throw new Error('Réponse FedaPay inattendue (page de paiement).');
    return { paymentId: String(id), url: token.url, expiresAt: new Date(Date.now() + PAGE_LIFETIME_MS) };
  }

  /** En-tête « t=<horodatage>,s=<signature> » ; HMAC-SHA256 de « <horodatage>.<corps brut> ». */
  parseWebhook(rawBody: Buffer, headers: IncomingHttpHeaders): WebhookEvent | null {
    if (!this.config.webhookSecret) return null;
    const parts = String(headers['x-fedapay-signature'] ?? '').split(',').map((p) => p.trim().split('='));
    const timestamp = parts.find(([k]) => k === 't')?.[1] ?? '';
    if (!/^\d+$/.test(timestamp) || Math.abs(Date.now() / 1000 - Number(timestamp)) > SIGNATURE_TOLERANCE_S) return null;
    const expected = createHmac('sha256', this.config.webhookSecret).update(`${timestamp}.`).update(rawBody).digest();
    const valid = parts.some(([k, v]) => {
      const given = Buffer.from(k === 's' && v ? v : '', 'hex');
      return given.length === expected.length && timingSafeEqual(given, expected);
    });
    if (!valid) return null;

    const body = JSON.parse(rawBody.toString()) as Json;
    const event = unwrap(body, 'event') ?? body;
    // La documentation nomme ce champ « name », la référence de l'API « type ».
    const type = String(event.name ?? event.type ?? '');
    const paymentId = String(event.object_id ?? (event.entity as Json | undefined)?.id ?? '');
    return {
      eventId: String(event.id ?? `${type}:${paymentId}:${timestamp}`), type,
      // Un événement client, par exemple, est reçu mais ne concerne aucun paiement.
      paymentId: type.startsWith('transaction.') && /^\d+$/.test(paymentId) ? paymentId : null,
    };
  }

  async fetchPayment(paymentId: string): Promise<ProviderPayment | null> {
    if (!/^\d+$/.test(paymentId)) return null;
    const t = unwrap(await this.call('GET', `/transactions/${paymentId}`), 'transaction');
    if (!t) return null;
    // Transaction créée ailleurs avec le même compte FedaPay : elle ne concerne pas Jobely.
    if (typeof t.merchant_reference !== 'string' || !UUID.test(t.merchant_reference)) {
      this.logger.warn(`Transaction FedaPay ${paymentId} sans référence Jobely : ignorée`);
      return null;
    }
    return {
      id: paymentId, reference: t.merchant_reference, status: this.status(t.status, paymentId),
      amountMinor: Number(t.amount), currency: await this.currency(Number(t.currency_id)),
    };
  }

  private status(status: unknown, paymentId: string): ProviderPayment['status'] {
    switch (status) {
      case 'pending': return 'pending';
      case 'approved': case 'transferred': case 'approved_partially_refunded': case 'transferred_partially_refunded': return 'succeeded';
      // « declined » et « canceled » peuvent encore aboutir : la base accepte un succès après un échec.
      case 'declined': case 'canceled': case 'expired': case 'refunded': return 'failed';
    }
    this.logger.warn(`Statut FedaPay inconnu pour ${paymentId} : ${String(status).slice(0, 40)}`);
    return 'pending'; // jamais d'activation sur un statut inconnu
  }

  /** Une transaction ne donne que l'identifiant de sa devise. */
  private async currency(id: number): Promise<string> {
    const known = this.currencies.get(id);
    if (known) return known;
    const iso = unwrap(await this.call('GET', `/currencies/${id}`), 'currency')?.iso;
    if (typeof iso !== 'string') throw new Error('Réponse FedaPay inattendue (devise).');
    this.currencies.set(id, iso);
    return iso;
  }

  /** null : élément introuvable (404). Jamais de clé ni de contenu dans les messages d'erreur, qui sont journalisés. */
  private async call(method: 'GET' | 'POST', path: string, body?: Json): Promise<Json | null> {
    const res = await fetch(`${this.config.apiUrl}/v1${path}`, {
      method, signal: AbortSignal.timeout(TIMEOUT_MS), redirect: 'error',
      headers: { authorization: `Bearer ${this.config.secretKey}`, accept: 'application/json', 'content-type': 'application/json' },
      body: body && JSON.stringify(body),
    }).catch((e: Error) => { throw new Error(`FedaPay injoignable (${e.name})`); });
    if (res.status === 404 && method === 'GET') return null;
    if (!res.ok) throw new Error(`FedaPay a refusé la demande (HTTP ${res.status}${res.status === 401 ? ', clé secrète invalide' : ''})`);
    return await res.json().catch(() => { throw new Error('Réponse FedaPay illisible.'); }) as Json;
  }
}

/** FedaPay enveloppe chaque objet : { "v1/transaction": { … } }. */
function unwrap(body: Json | null, kind: string): Json | null {
  return (body?.[`v1/${kind}`] as Json | undefined) ?? null;
}
