import { Inject, Injectable, Logger } from '@nestjs/common';
import { APP_ENV } from '../config/config.module';
import type { AppEnv } from '../config/env';
import { EmailMessage, EmailSender } from './email-sender';

const TIMEOUT_MS = 10_000;

/** https://developers.brevo.com/reference/sendtransacemail */
@Injectable()
export class BrevoEmailSender extends EmailSender {
  private readonly logger = new Logger(BrevoEmailSender.name);

  constructor(@Inject(APP_ENV) private readonly env: AppEnv) { super(); }

  get configured(): boolean {
    return Boolean(this.env.brevoApiKey && this.env.emailSenderAddress);
  }

  async send(message: EmailMessage): Promise<void> {
    if (!this.configured) throw new Error('Brevo non configuré.');
    let res: Response;
    try {
      res = await fetch(`${this.env.brevoApiUrl}/v3/smtp/email`, {
        method: 'POST',
        headers: { 'api-key': this.env.brevoApiKey!, 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({
          sender: { email: this.env.emailSenderAddress, name: this.env.emailSenderName },
          to: [message.to], subject: message.subject, htmlContent: message.html, textContent: message.text,
        }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (e) {
      this.logger.error(`Brevo injoignable (${(e as Error).name})`);
      throw new Error('Brevo injoignable.');
    }
    if (res.status === 201) return;
    // Ni destinataire, ni contenu, ni clé dans les journaux : uniquement le statut et le code Brevo.
    const code = await res.json().then((b) => String((b as { code?: unknown } | null)?.code ?? '').slice(0, 60), () => '');
    this.logger.error(`Brevo a refusé l'envoi (HTTP ${res.status}${code ? `, ${code}` : ''})`);
    throw new Error('Envoi refusé par Brevo.');
  }
}
