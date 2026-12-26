import { Controller, Get, Header, HttpCode, Param, Post, RawBodyRequest, Req } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import type { Request } from 'express';
import { apiError } from '../common/api-error';
import { PaymentProvider } from './payment-provider';
import { PaymentsService } from './payments.service';
import { TestPaymentProvider } from './test-payment-provider';

/** Appelé par le prestataire, sans jeton : l'authenticité vient de la signature. */
@ApiExcludeController()
@SkipThrottle()
@Controller('payments/webhooks')
export class PaymentWebhookController {
  constructor(private readonly payments: PaymentsService) {}

  @Post(':provider')
  @HttpCode(200)
  async receive(@Param('provider') provider: string, @Req() req: RawBodyRequest<Request>) {
    await this.payments.handleWebhook(provider, req.rawBody ?? Buffer.alloc(0), req.headers);
    return { received: true };
  }
}

const page = (title: string, body: string) => `<!doctype html><html lang="fr"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
<style>body{font:16px system-ui;margin:0;padding:24px;max-width:420px;margin:auto;color:#0B1020}p.t{background:#FEF3C7;padding:12px;border-radius:8px}
button{width:100%;padding:14px;margin:6px 0;border:0;border-radius:12px;font:600 16px system-ui;background:#4F46E5;color:#fff}button.n{background:#E5E7EB;color:#0B1020}</style>
<p class="t"><b>PAIEMENT DE TEST</b> · aucun argent n'est débité</p><h1>${title}</h1>${body}</html>`;

/** Page du prestataire de test. 404 dès qu'un autre prestataire (ou aucun) est configuré. */
@ApiExcludeController()
@Controller('payments/test')
export class TestPaymentController {
  constructor(private readonly provider: PaymentProvider, private readonly payments: PaymentsService) {}

  @Get(':id')
  @Header('Content-Type', 'text/html; charset=utf-8')
  @Header('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'")
  async show(@Param('id') id: string) {
    const p = await this.test().fetchPayment(id);
    if (!p) throw apiError.resourceNotFound();
    if (p.status === 'succeeded') return page('Paiement déjà effectué', this.back(id));
    return page('Abonnement Jobely', `<p>Montant : ${p.amountMinor} ${p.currency} (plus petite unité)</p>
      <form method="post" action="/payments/test/${p.id}/succeeded"><button>Simuler un paiement réussi</button></form>
      <form method="post" action="/payments/test/${p.id}/failed"><button class="n">Simuler un refus</button></form>`);
  }

  @Post(':id/:outcome')
  @HttpCode(200)
  @Header('Content-Type', 'text/html; charset=utf-8')
  async complete(@Param('id') id: string, @Param('outcome') outcome: string) {
    if (outcome !== 'succeeded' && outcome !== 'failed') throw apiError.resourceNotFound();
    const webhook = this.test().complete(id, outcome);
    if (!webhook) throw apiError.resourceNotFound();
    await this.payments.handleWebhook('test', webhook.body, webhook.headers); // même chemin qu'un vrai webhook
    return page(outcome === 'succeeded' ? 'Paiement de test accepté' : 'Paiement de test refusé', this.back(id));
  }

  /** L'adresse vient de la configuration et d'un identifiant vérifié : rien à échapper. */
  private back(id: string): string {
    const url = this.test().returnUrl(id);
    return url ? `<p><a href="${url}">Revenir sur Jobely</a></p>` : '<p>Revenez dans l\'application Jobely.</p>';
  }

  private test(): TestPaymentProvider {
    if (!(this.provider instanceof TestPaymentProvider)) throw apiError.resourceNotFound();
    return this.provider;
  }
}
