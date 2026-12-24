import { Inject, Injectable, OnModuleDestroy, UnauthorizedException } from '@nestjs/common';
import { Kysely, PostgresDialect, Transaction, sql } from 'kysely';
import { Pool } from 'pg';
import { APP_ENV } from '../config/config.module';
import type { AppEnv } from '../config/env';
import type { DB } from './types';
import type { RequestContext } from './request-context';

export type Trx = Transaction<DB>;

/**
 * Point d'accès UNIQUE à la base. Chaque transaction pose le contexte de requête
 * (set_config local) afin que la RLS PostgreSQL isole les entreprises.
 */
@Injectable()
export class DbService implements OnModuleDestroy {
  readonly kysely: Kysely<DB>;

  constructor(@Inject(APP_ENV) env: AppEnv) {
    this.kysely = new Kysely<DB>({
      dialect: new PostgresDialect({
        pool: new Pool({
          connectionString: env.databaseUrl,
          max: env.dbPoolMax,
          ssl: env.databaseSsl ? { rejectUnauthorized: false } : undefined,
          statement_timeout: 15_000,
          idle_in_transaction_session_timeout: 30_000,
        }),
      }),
    });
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

  /** Contexte complet d'une requête authentifiée. Vérifie que la session n'est pas révoquée. */
  withContext<T>(ctx: RequestContext, fn: (trx: Trx) => Promise<T>): Promise<T> {
    return this.kysely.transaction().execute(async (trx) => {
      await sql`select set_config('app.current_user', ${ctx.userId}, true),
                       set_config('app.current_company', ${ctx.companyId}, true),
                       set_config('app.current_membership', ${ctx.membershipId}, true)`.execute(trx);
      const session = await trx
        .selectFrom('platform.device_session')
        .select('id')
        .where('id', '=', ctx.sessionId)
        .where('revoked_at', 'is', null)
        .where('expires_at', '>', sql<Date>`now()`)
        .executeTakeFirst();
      if (!session) throw new UnauthorizedException({ code: 'session_revoked', message: 'Session expirée ou révoquée.' });
      return fn(trx);
    });
  }

  async ping(): Promise<void> {
    await sql`select 1`.execute(this.kysely);
  }

  async onModuleDestroy(): Promise<void> {
    await this.kysely.destroy();
  }
}
