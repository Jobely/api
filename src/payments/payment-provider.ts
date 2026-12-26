import type { IncomingHttpHeaders } from 'http';

export type PaymentMethod = 'card' | 'mobile_money';

export interface CheckoutRequest {
  reference: string; // identifiant de notre tentative, renvoyé par le prestataire
  amountMinor: number;
  currency: string;
  description: string;
  returnUrl?: string; // page ouverte à la fin du paiement ; elle ne prouve rien : seul l'état relu compte
}
export interface Checkout { paymentId: string; url: string; expiresAt: Date }
export interface ProviderPayment { id: string; reference: string; status: 'pending' | 'succeeded' | 'failed'; amountMinor: number; currency: string }
/** paymentId null : événement authentique mais sans rapport avec un paiement. */
export interface WebhookEvent { eventId: string; type: string; paymentId: string | null }

/**
 * Prestataire de paiement. Le client paie sur une page hébergée par le prestataire :
 * aucun numéro de carte ni code mobile money ne passe par Jobely.
 */
export abstract class PaymentProvider {
  abstract readonly name: string;
  /** Vide : aucun prestataire configuré, le paiement répond 503. */
  abstract readonly methods: readonly PaymentMethod[];
  /** Devises encaissées ; à restreindre si le prestataire n'en accepte que certaines. */
  supportsCurrency(_currency: string): boolean { return true; }
  abstract createCheckout(request: CheckoutRequest): Promise<Checkout>;
  /** Vérifie la signature sur le corps brut ; renvoie null si elle est fausse. */
  abstract parseWebhook(rawBody: Buffer, headers: IncomingHttpHeaders): WebhookEvent | null;
  /** État réel du paiement : la seule information sur laquelle on active un abonnement. */
  abstract fetchPayment(paymentId: string): Promise<ProviderPayment | null>;
}

export class UnconfiguredPaymentProvider extends PaymentProvider {
  readonly name = 'none';
  readonly methods = [];
  createCheckout(): Promise<Checkout> { return Promise.reject(new Error('Aucun prestataire de paiement.')); }
  parseWebhook(): null { return null; }
  fetchPayment(): Promise<null> { return Promise.resolve(null); }
}
