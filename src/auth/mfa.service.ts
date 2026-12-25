import { Inject, Injectable, Logger } from '@nestjs/common';
import { createHmac, randomBytes } from 'crypto';
import { sql } from 'kysely';
import { writeAudit } from '../audit/audit';
import { apiError } from '../common/api-error';
import { open, seal } from '../common/secret-box';
import { base32, matchTotp, otpauthUri } from '../common/totp';
import { APP_ENV } from '../config/config.module';
import type { AppEnv } from '../config/env';
import { DbService, OWN_ACCOUNT, Trx } from '../database/db.service';
import type { RequestContext } from '../database/request-context';
import { EmailSender } from '../email/email-sender';
import type { ClientMeta } from './auth.service';
import { countFailure } from './login-failures';
import { mfaRemovedEmail } from './mfa-email';
import { assertRecentPassword } from './recent-password';

const RECOVERY_CODES = 10;
const SETUP_MINUTES = 60;

/** Double authentification : application TOTP et codes de secours à usage unique. */
@Injectable()
export class MfaService {
  private readonly logger = new Logger(MfaService.name);

  constructor(private readonly db: DbService, private readonly mailer: EmailSender, @Inject(APP_ENV) private readonly env: AppEnv) {}

  async isActive(trx: Trx, userId: string): Promise<boolean> {
    const { rows } = await sql<{ active: boolean }>`select platform.mfa_active(${userId}) as active`.execute(trx);
    return rows[0].active;
  }

  /**
   * Vérifie un code dans la transaction de l'opération qu'il autorise. Faux : l'essai est compté, l'appelant doit alors
   * VALIDER la transaction puis répondre en dehors. Le compte est verrouillé en ligne : des essais simultanés ne contournent pas la limite.
   * `consume: false` : contrôle seul, le même code sera redonné juste après (choix de l'entreprise).
   */
  async attempt(trx: Trx, userId: string, code: string, meta: ClientMeta, consume = true): Promise<boolean> {
    const { rows: [account] } = await sql<{ locked: boolean }>`
      select coalesce(locked_until > now(), false) as locked from platform.user_account where id = ${userId} for update`.execute(trx);
    if (!account || account.locked) throw apiError.rateLimited();
    const ok = /^\d{6}$/.test(code) ? await this.checkTotp(trx, userId, code, consume) : await this.checkRecovery(trx, userId, code, consume);
    if (!ok) await countFailure(trx, userId, 'code_failed', meta);
    return ok;
  }

  // ------------------------------------------------------------- son propre compte
  /** Nouveau secret, sans effet tant qu'un premier code n'a pas prouvé que l'application le connaît. */
  async setup(ctx: RequestContext): Promise<{ secret: string; uri: string }> {
    const key = this.requireKey();
    const secret = randomBytes(20);
    return this.db.withContext(ctx, async (trx) => {
      await assertRecentPassword(trx, ctx);
      const { rows: [me] } = await sql<{ email: string }>`select email::text as email from platform.user_account where id = ${ctx.userId} for update`.execute(trx);
      if (await this.isActive(trx, ctx.userId)) throw apiError.conflict('mfa_already_enabled', 'La double authentification est déjà active.');
      await sql`insert into platform.mfa_factor (user_id, factor_type, secret_enc) values (${ctx.userId}, 'totp', ${seal(key, secret, this.context(ctx.userId))})
                on conflict (user_id, factor_type) do update set secret_enc = excluded.secret_enc, last_step = 0, created_at = now()`.execute(trx);
      return { secret: base32(secret), uri: otpauthUri(secret, me.email, 'Jobely') };
    }, OWN_ACCOUNT);
  }

  /** Active la protection, ferme les autres sessions et donne les codes de secours, une seule fois. */
  async confirm(ctx: RequestContext, code: string, meta: ClientMeta): Promise<{ recoveryCodes: string[] }> {
    const key = this.requireKey();
    return this.db.withContext(ctx, async (trx) => {
      await sql`select 1 from platform.user_account where id = ${ctx.userId} for update`.execute(trx);
      const { rows: [f] } = await sql<{ secret: Buffer }>`
        select secret_enc as secret from platform.mfa_factor
        where user_id = ${ctx.userId} and factor_type = 'totp' and confirmed_at is null
          and created_at > now() - make_interval(mins => ${SETUP_MINUTES})`.execute(trx);
      if (!f) throw apiError.codeExpired();
      const step = matchTotp(open(key, f.secret, this.context(ctx.userId)), code);
      if (step === null) throw apiError.codeInvalid(); // rien à deviner : la personne vient de recevoir le secret
      await sql`update platform.mfa_factor set confirmed_at = now(), last_used_at = now(), last_step = ${step}
                where user_id = ${ctx.userId} and factor_type = 'totp'`.execute(trx);
      await sql`update platform.device_session set mfa_verified_at = now() where id = ${ctx.sessionId}`.execute(trx);
      await sql`update platform.device_session set revoked_at = now(), revoked_reason = 'mfa_enabled'
                where user_id = ${ctx.userId} and id <> ${ctx.sessionId} and revoked_at is null`.execute(trx);
      await this.audit(trx, ctx, 'account.mfa_enabled', meta);
      return { recoveryCodes: await this.newRecoveryCodes(trx, key, ctx.userId) };
    }, OWN_ACCOUNT);
  }

  /** Aussi pour changer de téléphone. Si l'entreprise l'exige, il faudra la réactiver avant de continuer. */
  async disable(ctx: RequestContext, code: string, meta: ClientMeta): Promise<void> {
    const me = await this.withCode(ctx, code, meta, async (trx) => {
      await sql`delete from platform.mfa_recovery_code where user_id = ${ctx.userId}`.execute(trx);
      await sql`delete from platform.mfa_factor where user_id = ${ctx.userId}`.execute(trx);
      await this.audit(trx, ctx, 'account.mfa_disabled', meta);
      const { rows } = await sql<{ email: string; firstName: string | null }>`
        select u.email::text as email, (select e.first_name from hr.employee e where e.membership_id = ${ctx.membershipId}) as "firstName"
        from platform.user_account u where u.id = ${ctx.userId}`.execute(trx);
      return rows[0];
    });
    await this.warnRemoved('self', me.email, me.firstName);
  }

  async renewRecoveryCodes(ctx: RequestContext, code: string, meta: ClientMeta): Promise<{ recoveryCodes: string[] }> {
    return this.withCode(ctx, code, meta, async (trx) => {
      await this.audit(trx, ctx, 'account.recovery_codes_renewed', meta);
      return { recoveryCodes: await this.newRecoveryCodes(trx, this.requireKey(), ctx.userId) };
    });
  }

  /** La protection est déjà retirée : un e-mail non parti est journalisé, sans présenter l'opération comme un échec. */
  async warnRemoved(by: 'self' | 'company' | 'support', email: string, firstName: string | null): Promise<void> {
    if (!this.mailer.configured) return;
    await this.mailer.send({ to: { email, name: firstName ?? undefined }, ...mfaRemovedEmail(by, firstName, this.env.contactEmail) })
      .catch(() => this.logger.error('Avertissement de double authentification retirée non envoyé.'));
  }

  // ------------------------------------------------------------------ interne
  /** Mot de passe récent ET code valable. */
  private async withCode<T>(ctx: RequestContext, code: string, meta: ClientMeta, fn: (trx: Trx) => Promise<T>): Promise<T> {
    const result = await this.db.withContext(ctx, async (trx) => {
      await assertRecentPassword(trx, ctx);
      if (!(await this.isActive(trx, ctx.userId))) throw apiError.conflict('mfa_not_enabled', 'La double authentification n\'est pas active.');
      if (!(await this.attempt(trx, ctx.userId, code, meta))) return null;
      await sql`update platform.user_account set failed_login_count = 0, locked_until = null where id = ${ctx.userId}`.execute(trx);
      return { value: await fn(trx) };
    }, OWN_ACCOUNT);
    if (!result) throw apiError.codeInvalid();
    return result.value;
  }

  private async checkTotp(trx: Trx, userId: string, code: string, consume: boolean): Promise<boolean> {
    const key = this.requireKey();
    const { rows: [f] } = await sql<{ secret: Buffer; lastStep: string }>`
      select secret_enc as secret, last_step as "lastStep" from platform.mfa_factor
      where user_id = ${userId} and factor_type = 'totp' and confirmed_at is not null`.execute(trx);
    if (!f) return false;
    const step = matchTotp(this.unseal(key, f.secret, userId), code);
    if (step === null || step <= Number(f.lastStep)) return false;
    if (consume) await sql`update platform.mfa_factor set last_step = ${step}, last_used_at = now() where user_id = ${userId} and factor_type = 'totp'`.execute(trx);
    return true;
  }

  private async checkRecovery(trx: Trx, userId: string, code: string, consume: boolean): Promise<boolean> {
    const hash = this.recoveryHash(this.requireKey(), userId, code);
    const { rows } = await (consume
      ? sql`update platform.mfa_recovery_code set used_at = now() where user_id = ${userId} and code_hash = ${hash} and used_at is null returning 1`
      : sql`select 1 from platform.mfa_recovery_code where user_id = ${userId} and code_hash = ${hash} and used_at is null`).execute(trx);
    return rows.length === 1;
  }

  private async newRecoveryCodes(trx: Trx, key: Buffer, userId: string): Promise<string[]> {
    const codes = Array.from({ length: RECOVERY_CODES }, () => {
      const c = base32(randomBytes(7)).slice(0, 10); // 50 bits
      return `${c.slice(0, 5)}-${c.slice(5)}`;
    });
    await sql`delete from platform.mfa_recovery_code where user_id = ${userId}`.execute(trx);
    await sql`insert into platform.mfa_recovery_code (user_id, code_hash)
              values ${sql.join(codes.map((c) => sql`(${userId}, ${this.recoveryHash(key, userId, c)})`))}`.execute(trx);
    return codes;
  }

  private recoveryHash(key: Buffer, userId: string, code: string): Buffer {
    return createHmac('sha256', key).update(`mfa-recovery\n${userId}\n${code.toUpperCase().replace(/[^A-Z0-9]/g, '')}`).digest();
  }

  private context = (userId: string) => `mfa-totp:${userId}`;

  /** Clé changée : aucun code ne peut être vérifié. On refuse, sans jamais laisser passer. */
  private unseal(key: Buffer, box: Buffer, userId: string): Buffer {
    try {
      return open(key, box, this.context(userId));
    } catch {
      this.logger.error('Secret de double authentification illisible : ACCOUNT_ENCRYPTION_KEY a-t-elle changé ?');
      throw apiError.notConfigured('mfa_not_configured');
    }
  }

  private requireKey(): Buffer {
    if (!this.env.accountEncryptionKey) throw apiError.notConfigured('mfa_not_configured');
    return this.env.accountEncryptionKey;
  }

  private audit(trx: Trx, ctx: RequestContext, action: string, meta: ClientMeta): Promise<void> {
    return writeAudit(trx, ctx, { action, resourceType: 'user_account', resourceId: ctx.userId, ip: meta.ip, userAgent: meta.userAgent });
  }
}
