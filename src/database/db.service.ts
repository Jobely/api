import { Inject, Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { Kysely, PostgresDialect, Transaction, sql } from 'kysely';
import { Pool } from 'pg';
import { apiError } from '../common/api-error';
import { APP_ENV } from '../config/config.module';
import type { AppEnv } from '../config/env';
import type { DB } from './types';
import type { RequestContext } from './request-context';

export type Trx = Transaction<DB>;
export interface ContextOptions { allowInactiveSubscription?: boolean; allowTemporaryPassword?: boolean; allowWithoutMfa?: boolean }

/** Sécurité de son propre compte : possible même sans abonnement ou après le délai fixé par l'entreprise. */
export const OWN_ACCOUNT: ContextOptions = { allowInactiveSubscription: true, allowWithoutMfa: true };

/**
 * Point d'accès UNIQUE à la base. Chaque transaction pose le contexte de requête
 * (set_config local) afin que la RLS PostgreSQL isole les entreprises.
 */
@Injectable()
export class DbService implements OnModuleDestroy {
  readonly kysely: Kysely<DB>;
  private readonly logger = new Logger(DbService.name);

  constructor(@Inject(APP_ENV) env: AppEnv) {
    const pool = new Pool({
      connectionString: env.databaseUrl,
      max: env.dbPoolMax,
      ssl: env.databaseSsl ? { rejectUnauthorized: false } : undefined,
      statement_timeout: 15_000,
      idle_in_transaction_session_timeout: 30_000,
    });
    // Sans écouteur, une connexion au repos coupée par la base (redémarrage, réseau) arrêterait toute l'API. Le pool en rouvre une.
    pool.on('error', (e: NodeJS.ErrnoException) => this.logger.warn(`Connexion à la base perdue (${e.code ?? e.name})`));
    this.kysely = new Kysely<DB>({ dialect: new PostgresDialect({ pool }) });
  }

  /** Flux d'authentification : recherche d'un compte avant que l'utilisateur soit connu. */
  withAuthFlow<T>(fn: (trx: Trx) => Promise<T>): Promise<T> {
    return this.kysely.transaction().execute(async (trx) => {
      await sql`select set_config('app.auth_flow', 'on', true)`.execute(trx);
      return fn(trx);
    });
  }

  /** Contexte « utilisateur seul » (avant le choix de l'entreprise : connexion, refresh). */
  withUser<T>(userId: string, fn: (trx: Trx) => Promise<T>): Promise<T> {
    return this.kysely.transaction().execute(async (trx) => {
      await sql`select set_config('app.current_user', ${userId}, true)`.execute(trx);
      return fn(trx);
    });
  }

  /**
   * Contexte complet d'une requête authentifiée. Refuse une session révoquée, une appartenance ou une
   * entreprise désactivée, et (par défaut) une entreprise sans essai ni abonnement en cours.
   * allowInactiveSubscription : réservé au profil, à la déconnexion et à la gestion de l'abonnement.
   * allowTemporaryPassword : réservé au profil, à la déconnexion et au changement de mot de passe.
   * allowWithoutMfa : réservé au profil, à la déconnexion et à la sécurité de son propre compte (délai de l'entreprise dépassé).
   * Un compte protégé n'accepte qu'une session ayant donné un code.
   */
  async withContext<T>(
    ctx: RequestContext, fn: (trx: Trx) => Promise<T>, opts: ContextOptions = {},
  ): Promise<T> {
    const session = { firstUse: false };
    try {
      return await this.runInContext(ctx, fn, opts, session);
    } finally {
      if (session.firstUse) await this.markUsed(ctx);
    }
  }

  /**
   * La session a servi : l'appareil l'a bien reçue, l'ancien jeton de renouvellement n'est plus accepté. Écrit à part, pour
   * rester vrai si l'opération est refusée. En cas d'échec, la requête suivante recommence.
   */
  private async markUsed(ctx: RequestContext): Promise<void> {
    await this.withUser(ctx.userId, (trx) => sql`
      update platform.device_session set first_used_at = now() where id = ${ctx.sessionId} and first_used_at is null`.execute(trx))
      .catch(() => this.logger.warn('Première utilisation d\'une session non enregistrée.'));
  }

  private runInContext<T>(
    ctx: RequestContext, fn: (trx: Trx) => Promise<T>, opts: ContextOptions, session: { firstUse: boolean },
  ): Promise<T> {
    return this.kysely.transaction().execute(async (trx) => {
      await sql`select set_config('app.current_user', ${ctx.userId}, true),
                       set_config('app.current_company', ${ctx.companyId}, true),
                       set_config('app.current_membership', ${ctx.membershipId}, true),
                       set_config('app.lang', ${ctx.lang ?? 'fr'}, true)`.execute(trx);
      const { rows } = await sql<{ access: boolean; temporary: boolean; mfa: boolean; verified: boolean; overdue: boolean; unused: boolean }>`
        select billing.has_active_access(c.id) as access, u.temporary_password_expires_at is not null as temporary,
               platform.mfa_active(u.id) as mfa, s.mfa_verified_at is not null as verified, coalesce(platform.mfa_deadline(m.id) <= now(), false) as overdue,
               s.first_used_at is null as unused
        from platform.device_session s
        join platform.user_account u on u.id = s.user_id
        join platform.membership m on m.id = s.membership_id and m.company_id = s.company_id
        join platform.company c on c.id = m.company_id
        where s.id = ${ctx.sessionId} and s.user_id = ${ctx.userId}
          and s.company_id = ${ctx.companyId} and s.membership_id = ${ctx.membershipId}
          and s.revoked_at is null and s.expires_at > now()
          and m.status = 'active' and c.status = 'active'`.execute(trx);
      if (!rows[0] || (rows[0].mfa && !rows[0].verified)) throw apiError.sessionRevoked();
      session.firstUse = rows[0].unused;
      if (rows[0].temporary && !opts.allowTemporaryPassword) throw apiError.passwordChangeRequired();
      if (rows[0].overdue && !rows[0].mfa && !opts.allowWithoutMfa) throw apiError.mfaSetupRequired();
      if (!rows[0].access && !opts.allowInactiveSubscription) throw apiError.subscriptionRestricted();
      return fn(trx);
    });
  }

  /**
   * Administration de la plateforme : bascule, pour cette transaction seulement, sur jobly_platform_admin.
   * Ce rôle voit le catalogue commercial et les comptes admin, mais aucune donnée RH. Réservé à src/admin.
   */
  withAdmin<T>(fn: (trx: Trx) => Promise<T>): Promise<T> {
    return this.kysely.transaction().execute(async (trx) => {
      await sql`set local role jobly_platform_admin`.execute(trx);
      return fn(trx);
    });
  }

  /** Résultat d'un paiement relu chez le prestataire. Seul rôle pouvant activer un abonnement. Réservé à src/payments. */
  withBilling<T>(fn: (trx: Trx) => Promise<T>): Promise<T> {
    return this.kysely.transaction().execute(async (trx) => {
      await sql`set local role jobly_billing`.execute(trx);
      return fn(trx);
    });
  }

  /** Tâches automatiques, sans utilisateur : rappels d'abonnement, crédit des congés, rappels, envoi et effacement des notifications, effacement des conversations avec Jobe, suppression des entreprises, surveillance des sauvegardes. Réservé à src/account-deletion/company-purge.service.ts, src/reminders, src/notifications, src/assistant/assistant-purge.service.ts, src/backups et src/leave/leave-credit.service.ts. */
  withScheduler<T>(fn: (trx: Trx) => Promise<T>): Promise<T> {
    return this.kysely.transaction().execute(async (trx) => {
      await sql`set local role jobly_scheduler`.execute(trx);
      return fn(trx);
    });
  }

  /**
   * Données de paie : bascule sur jobly_payroll le temps de `fn`, à l'intérieur d'un withContext, puis revient au
   * rôle normal. Les droits de l'appelant se vérifient AVANT (ce rôle ne lit pas iam). Réservé à src/payroll.
   */
  async asPayroll<T>(trx: Trx, fn: () => Promise<T>): Promise<T> {
    await sql`set local role jobly_payroll`.execute(trx);
    const result = await fn(); // en cas d'erreur, l'annulation de la transaction rétablit le rôle
    await sql`set local role none`.execute(trx);
    return result;
  }

  async ping(): Promise<void> {
    await sql`select 1`.execute(this.kysely);
  }

  async onModuleDestroy(): Promise<void> {
    await this.kysely.destroy();
  }
}
