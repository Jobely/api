import { sql } from 'kysely';
import type { Trx } from '../database/db.service';
import type { RequestContext } from '../database/request-context';

/**
 * À prendre avant de fermer des sessions. Un renouvellement prend le même verrou (platform.consume_refresh) :
 * sans lui, la session qu'il ouvre au même instant échapperait à la fermeture.
 */
export async function lockAccount(trx: Trx, ctx: RequestContext): Promise<void> {
  await sql`select 1 from platform.user_account where id = ${ctx.userId} for no key update`.execute(trx);
}

/** Ferme toutes les sessions de la personne sauf celle-ci. Renvoie le nombre d'autres appareils déconnectés. */
export async function closeOtherSessions(trx: Trx, ctx: RequestContext, reason: string): Promise<number> {
  await lockAccount(trx, ctx);
  const { rows } = await sql<{ other: boolean; family: string }>`
    update platform.device_session s set revoked_at = now(), revoked_reason = ${reason}
    from platform.device_session mine
    where mine.id = ${ctx.sessionId} and s.user_id = ${ctx.userId} and s.id <> mine.id and s.revoked_at is null
    returning s.token_family <> mine.token_family as other, s.token_family as family`.execute(trx);
  // L'ancien jeton de cet appareil ne doit plus pouvoir être renouvelé une seconde fois.
  await sql`update platform.device_session set rotated_from = null where id = ${ctx.sessionId}`.execute(trx);
  return new Set(rows.filter((r) => r.other).map((r) => r.family)).size;
}
