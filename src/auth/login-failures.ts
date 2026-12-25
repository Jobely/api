import { sql } from 'kysely';
import type { Trx } from '../database/db.service';
import type { ClientMeta } from './auth.service';

const MAX_FAILED_LOGINS = 5;
const LOCK_MINUTES = 15;

/** Compte un essai manqué (mot de passe ou code, même compteur) et verrouille le compte au cinquième. */
export async function countFailure(trx: Trx, userId: string, kind: 'password_failed' | 'code_failed', meta: ClientMeta): Promise<void> {
  await sql`update platform.user_account
               set failed_login_count = failed_login_count + 1,
                   locked_until = case when failed_login_count + 1 >= ${MAX_FAILED_LOGINS}
                                       then now() + make_interval(mins => ${LOCK_MINUTES})
                                       else locked_until end
             where id = ${userId}`.execute(trx);
  await recordLogin(trx, userId, kind, meta);
}

/** Historique que chacun consulte (migration 041) ; une connexion réussie alerte aussi ses autres appareils. */
export async function recordLogin(
  trx: Trx, userId: string, kind: 'login' | 'password_failed' | 'code_failed', meta: ClientMeta, session?: { companyId: string; family: string },
): Promise<void> {
  await sql`select platform.record_login(${userId}, ${kind}, ${session?.companyId ?? null}::uuid, ${session?.family ?? null}::uuid,
    ${meta.ip ?? null}::inet, ${meta.deviceLabel ?? null}, ${meta.userAgent ?? null})`.execute(trx);
}
