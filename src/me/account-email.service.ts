import { Inject, Injectable, Logger } from '@nestjs/common';
import { sql } from 'kysely';
import { writeAudit } from '../audit/audit';
import { accountHash, newAccountCode } from '../auth/account-code';
import type { ClientMeta } from '../auth/auth.service';
import { assertRecentPassword } from '../auth/recent-password';
import { apiError } from '../common/api-error';
import { APP_ENV } from '../config/config.module';
import type { AppEnv } from '../config/env';
import { DbService } from '../database/db.service';
import type { RequestContext } from '../database/request-context';
import { EmailSender } from '../email/email-sender';
import { addressChangedEmail, verificationEmail } from './verification-email';

type CodeResult = 'ok' | 'limited' | 'verified' | 'taken';

/** Vérification et changement de l'adresse du compte (migrations 038 et 039). */
@Injectable()
export class AccountEmailService {
  private readonly logger = new Logger(AccountEmailService.name);

  constructor(private readonly db: DbService, private readonly mailer: EmailSender, @Inject(APP_ENV) private readonly env: AppEnv) {}

  /** Envoie un code à l'adresse du compte, ou à `email`, qui ne la remplacera qu'une fois le code saisi. */
  async sendCode(ctx: RequestContext, email: string | undefined): Promise<{ email: string }> {
    if (!this.mailer.configured) throw apiError.notConfigured('email_not_configured');
    const code = newAccountCode();
    const request = await this.db.withContext(ctx, async (trx) => {
      const me = await sql<{ email: string; firstName: string | null }>`
        select u.email::text as email, (select e.first_name from hr.employee e where e.membership_id = ${ctx.membershipId}) as "firstName"
        from platform.user_account u where u.id = ${ctx.userId}`.execute(trx);
      const { email: current, firstName } = me.rows[0];
      if (email && email !== current.toLowerCase()) await assertRecentPassword(trx, ctx);
      const { rows: [r] } = await sql<{ result: CodeResult; id: string; email: string }>`
        select o_result as result, o_id as id, o_email as email
        from platform.request_email_code(${email ?? null}, ${this.hash(ctx, code)})`.execute(trx);
      if (r.result === 'verified') throw apiError.conflict('email_already_verified', 'Votre adresse est déjà vérifiée.');
      if (r.result === 'taken') throw apiError.emailUnavailable();
      if (r.result === 'limited') throw apiError.rateLimited();
      return { ...r, firstName };
    });

    // Envoi hors transaction : aucun verrou n'est gardé pendant l'appel au prestataire.
    try {
      await this.mailer.send({ to: { email: request.email, name: request.firstName ?? undefined }, ...verificationEmail(request.firstName, code) });
    } catch {
      await this.db.withContext(ctx, (trx) => sql`select platform.cancel_email_code(${request.id})`.execute(trx));
      throw apiError.emailSendFailed();
    }
    return { email: request.email };
  }

  async confirm(ctx: RequestContext, code: string, meta: ClientMeta): Promise<void> {
    const { result, previous } = await this.db.withContext(ctx, async (trx) => {
      const { rows: [r] } = await sql<{ result: 'ok' | 'invalid' | 'expired' | 'taken'; changed: boolean; previous: string | null }>`
        select o_result as result, o_changed as changed, o_previous as previous from platform.confirm_email(${this.hash(ctx, code)})`.execute(trx);
      if (r.result === 'ok') {
        await writeAudit(trx, ctx, {
          action: 'account.email_verified', resourceType: 'user_account', resourceId: ctx.userId, ip: meta.ip, userAgent: meta.userAgent,
          details: { changed: r.changed },
        });
      }
      return r; // l'essai manqué est compté : il ne faut pas annuler la transaction
    });
    if (result === 'invalid') throw apiError.codeInvalid();
    if (result === 'expired') throw apiError.codeExpired();
    if (result === 'taken') throw apiError.emailUnavailable();
    // Le changement est fait : un avertissement non parti ne doit pas le présenter comme un échec.
    if (previous) {
      await this.mailer.send({ to: { email: previous }, ...addressChangedEmail(this.env.contactEmail) })
        .catch(() => this.logger.error('Avertissement de changement d\'adresse non envoyé.'));
    }
  }

  private hash(ctx: RequestContext, code: string): Buffer {
    return accountHash(this.env, 'email-verification', ctx.userId, code);
  }
}
