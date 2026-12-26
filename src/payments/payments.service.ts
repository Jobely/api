import { Inject, Injectable, Logger } from '@nestjs/common';
import type { IncomingHttpHeaders } from 'http';
import { sql } from 'kysely';
import { writeAudit } from '../audit/audit';
import { apiError } from '../common/api-error';
import { mapPgError } from '../common/pg-error';
import { APP_ENV } from '../config/config.module';
import type { AppEnv } from '../config/env';
import { DbService, Trx } from '../database/db.service';
import type { RequestContext } from '../database/request-context';
import { PaymentProvider } from './payment-provider';

interface AttemptRow { o_id: string; o_amount_minor: string; o_currency: string; o_plan_name: string; o_checkout_url: string | null; o_expires_at: Date | null }

/** Paiement d'une facture d'abonnement. L'activation n'a lieu qu'après relecture du paiement chez le prestataire. */
@Injectable()
export class PaymentsService {
  private readonly log = new Logger(PaymentsService.name);

  constructor(private readonly db: DbService, private readonly provider: PaymentProvider, @Inject(APP_ENV) private readonly env: AppEnv) {}

  /** Ouvre (ou reprend) la page de paiement hébergée par le prestataire. */
  async pay(ctx: RequestContext, invoiceId: string, meta: { ip?: string; userAgent?: string }, returnTo?: 'web'): Promise<{ url: string; expiresAt: Date }> {
    if (this.provider.methods.length === 0) throw apiError.notConfigured('payment_not_configured');
    // Un paiement confirmé tardivement est pris en compte avant d'en proposer un second.
    await this.refresh(ctx, invoiceId);
    const attempt = await this.inContext(ctx, async (trx) => {
      const a = (await sql<AttemptRow>`select * from billing.create_payment_attempt(${invoiceId}, ${this.provider.name})`.execute(trx)).rows[0];
      if (!this.provider.supportsCurrency(a.o_currency)) throw apiError.notConfigured('payment_not_configured'); // annule la tentative
      await writeAudit(trx, ctx, { action: 'payment.started', resourceType: 'invoice', resourceId: invoiceId, ...meta, details: { provider: this.provider.name } });
      return a;
    });
    if (attempt.o_checkout_url) return { url: attempt.o_checkout_url, expiresAt: attempt.o_expires_at! };

    // Appel hors transaction : aucun verrou n'est gardé pendant l'attente du prestataire.
    const checkout = await this.provider.createCheckout({
      reference: attempt.o_id, amountMinor: Number(attempt.o_amount_minor), currency: attempt.o_currency, description: `Jobely ${attempt.o_plan_name}`,
      // Dans le chemin : la documentation de FedaPay ne dit pas comment il complète une adresse qui a déjà des paramètres.
      returnUrl: returnTo === 'web' && this.env.webAppUrl ? `${this.env.webAppUrl}/subscription/return/${invoiceId}` : undefined,
    }).catch((e: Error) => { this.log.error(`Ouverture du paiement impossible : ${e.message}`); return null; });
    await this.inContext(ctx, (trx) => sql`
      select billing.attach_checkout(${attempt.o_id}, ${checkout?.paymentId ?? null}, ${checkout?.url ?? null}, ${checkout?.expiresAt ?? null})`.execute(trx));
    if (!checkout) throw apiError.paymentProviderUnavailable();
    return { url: checkout.url, expiresAt: checkout.expiresAt };
  }

  /** Vérifie tout de suite auprès du prestataire, sans attendre son webhook (retour dans l'application). */
  async refresh(ctx: RequestContext, invoiceId: string): Promise<void> {
    const pending = await this.inContext(ctx, async (trx) => (await sql<{ psp_payment_id: string }>`
      select psp_payment_id from billing.payment_attempt
      where invoice_id = ${invoiceId} and provider = ${this.provider.name} and status <> 'succeeded' and psp_payment_id is not null
      order by created_at desc limit 5`.execute(trx)).rows);
    for (const p of pending) await this.process(p.psp_payment_id);
  }

  async handleWebhook(provider: string, rawBody: Buffer, headers: IncomingHttpHeaders): Promise<void> {
    if (provider !== this.provider.name || this.provider.methods.length === 0) throw apiError.resourceNotFound();
    const event = this.provider.parseWebhook(rawBody, headers);
    if (!event) throw apiError.invalidSignature();
    if (event.paymentId) await this.process(event.paymentId, event);
  }

  private async process(paymentId: string, event?: { eventId: string; type: string }): Promise<void> {
    const p = await this.provider.fetchPayment(paymentId).catch((e: Error) => {
      this.log.error(`Relecture du paiement impossible : ${e.message}`);
      throw apiError.paymentProviderUnavailable(); // le prestataire renverra son webhook
    });
    if (!p) return;
    const result = await this.db.withBilling(async (trx) => (await sql<{ r: string }>`
      select billing.record_payment(${this.provider.name}, ${event?.eventId ?? null}, ${event?.type ?? null}, ${p.reference}::uuid, ${p.id},
                                    ${p.status}, ${p.amountMinor}, ${p.currency}) as r`.execute(trx)).rows[0].r);
    if (result === 'needs_review' || result === 'unknown_payment') this.log.warn(`Paiement ${p.id} : ${result}`);
  }

  private inContext<T>(ctx: RequestContext, fn: (trx: Trx) => Promise<T>): Promise<T> {
    return this.db.withContext(ctx, fn, { allowInactiveSubscription: true }).catch((e) => { throw mapPgError(e); });
  }
}
