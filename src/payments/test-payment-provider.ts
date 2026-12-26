import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'crypto';
import type { IncomingHttpHeaders } from 'http';
import { Checkout, CheckoutRequest, PaymentMethod, PaymentProvider, ProviderPayment, WebhookEvent } from './payment-provider';

/**
 * Prestataire de TEST : aucun argent. Il suit le même chemin qu'un vrai (page externe, webhook signé,
 * relecture du paiement), pour valider le parcours. `loadEnv` l'interdit en production.
 * En mémoire : un redémarrage de l'API oublie les paiements en cours.
 */
export class TestPaymentProvider extends PaymentProvider {
  readonly name = 'test';
  readonly methods: readonly PaymentMethod[] = ['card', 'mobile_money'];
  private readonly secret = randomBytes(32);
  private readonly payments = new Map<string, ProviderPayment & { description: string; returnUrl?: string }>();

  constructor(private readonly publicUrl: string) { super(); }

  async createCheckout(r: CheckoutRequest): Promise<Checkout> {
    const id = `test_${randomUUID()}`;
    this.payments.set(id, { id, reference: r.reference, status: 'pending', amountMinor: r.amountMinor, currency: r.currency, description: r.description, returnUrl: r.returnUrl });
    return { paymentId: id, url: `${this.publicUrl}/payments/test/${id}`, expiresAt: new Date(Date.now() + 86_400_000) };
  }

  parseWebhook(rawBody: Buffer, headers: IncomingHttpHeaders): WebhookEvent | null {
    const given = Buffer.from(String(headers['x-test-signature'] ?? ''));
    const expected = Buffer.from(this.sign(rawBody));
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
    return JSON.parse(rawBody.toString());
  }

  async fetchPayment(id: string) { return this.payments.get(id) ?? null; }

  returnUrl(id: string) { return this.payments.get(id)?.returnUrl; }

  /** Choix fait sur la page de test ; renvoie le webhook signé que le prestataire enverrait. */
  complete(id: string, outcome: 'succeeded' | 'failed'): { body: Buffer; headers: IncomingHttpHeaders } | null {
    const p = this.payments.get(id);
    if (!p || p.status === 'succeeded') return null;
    p.status = outcome;
    const body = Buffer.from(JSON.stringify({ eventId: `evt_${randomUUID()}`, type: `payment.${outcome}`, paymentId: id } satisfies WebhookEvent));
    return { body, headers: { 'x-test-signature': this.sign(body) } };
  }

  private sign(body: Buffer): string { return createHmac('sha256', this.secret).update(body).digest('hex'); }
}
