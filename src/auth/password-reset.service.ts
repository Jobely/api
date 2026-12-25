import { Inject, Injectable, Logger } from '@nestjs/common';
import * as argon2 from 'argon2';
import { createHmac, randomInt } from 'crypto';
import { sql } from 'kysely';
import { apiError } from '../common/api-error';
import { APP_ENV } from '../config/config.module';
import type { AppEnv } from '../config/env';
import { DbService } from '../database/db.service';
import { EmailSender } from '../email/email-sender';
import type { ClientMeta } from './auth.service';
import type { CompletePasswordResetDto, RequestPasswordResetDto, VerifyPasswordResetDto } from './dto/auth.dto';
import { passwordChangedEmail, resetCodeEmail } from './password-reset-email';
import { TokenService } from './token.service';

/**
 * Mot de passe oublié : code par e-mail, jeton à usage unique, nouveau mot de passe.
 * Aucune réponse ne dit si l'adresse a un compte ; délais et limites sont tenus par la base (migration 037).
 */
@Injectable()
export class PasswordResetService {
  private readonly logger = new Logger(PasswordResetService.name);

  constructor(
    private readonly db: DbService,
    private readonly tokens: TokenService,
    private readonly mailer: EmailSender,
    @Inject(APP_ENV) private readonly env: AppEnv,
  ) {}

  async request(dto: RequestPasswordResetDto): Promise<void> {
    if (!this.mailer.configured) throw apiError.notConfigured('email_not_configured');
    const code = String(randomInt(1_000_000)).padStart(6, '0');
    const { rows: [r] } = await this.db.withAuthFlow((trx) => sql<{ limited: boolean; email: string | null; firstName: string | null }>`
      select o_limited as limited, o_email as email, o_first_name as "firstName"
      from platform.request_password_reset(${this.hash('address', dto.email)}, ${dto.email}, ${this.hash('code', dto.email, code)})`.execute(trx));
    if (r.limited) throw apiError.rateLimited();
    // Après la réponse : la durée de l'envoi révélerait que le compte existe.
    if (r.email) this.sendLater({ to: { email: r.email, name: r.firstName ?? undefined }, ...resetCodeEmail(r.firstName, code) });
  }

  async verify(dto: VerifyPasswordResetDto): Promise<{ resetToken: string }> {
    const { token, hash } = this.tokens.newRefreshToken();
    const { rows: [r] } = await this.db.withAuthFlow((trx) => sql<{ result: 'ok' | 'invalid' | 'expired' }>`
      select platform.check_password_reset(${this.hash('address', dto.email)}, ${this.hash('code', dto.email, dto.code)}, ${hash}) as result`.execute(trx));
    if (r.result === 'invalid') throw apiError.codeInvalid();
    if (r.result === 'expired') throw apiError.codeExpired();
    return { resetToken: token };
  }

  async complete(dto: CompletePasswordResetDto, meta: ClientMeta): Promise<void> {
    const token = this.tokens.hashRefreshToken(dto.resetToken);
    const { rows: [found] } = await this.db.withAuthFlow((trx) => sql<{ temporaryHash: string | null }>`
      select o_temporary_hash as "temporaryHash" from platform.find_password_reset(${token})`.execute(trx));
    if (!found) throw apiError.codeExpired();
    if (found.temporaryHash && await argon2.verify(found.temporaryHash, dto.newPassword)) throw apiError.invalidField('newPassword', 'isDifferent');

    const hash = await argon2.hash(dto.newPassword, { type: argon2.argon2id });
    const { rows: [done] } = await this.db.withAuthFlow((trx) => sql<{ email: string; firstName: string | null }>`
      select o_email as email, o_first_name as "firstName"
      from platform.complete_password_reset(${token}, ${hash}, ${meta.ip ?? null}::inet, ${meta.userAgent ?? null})`.execute(trx));
    if (!done) throw apiError.codeExpired(); // course : jeton déjà servi
    this.sendLater({ to: { email: done.email, name: done.firstName ?? undefined }, ...passwordChangedEmail(done.firstName) });
  }

  /** Haché avec une clé du serveur : ni l'adresse ni un code à 6 chiffres ne se retrouvent depuis la base seule. */
  private hash(...parts: string[]): Buffer {
    return createHmac('sha256', this.env.jwtAccessSecret).update(['password-reset', ...parts].join('\n')).digest();
  }

  private sendLater(message: Parameters<EmailSender['send']>[0]): void {
    setImmediate(() => {
      // Le détail est journalisé par l'expéditeur ; jamais l'adresse ni le code.
      this.mailer.send(message).catch(() => this.logger.error('E-mail de mot de passe non envoyé.'));
    });
  }
}
