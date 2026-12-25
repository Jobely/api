import { sql } from 'kysely';
import { apiError } from '../common/api-error';
import type { Trx } from '../database/db.service';
import type { RequestContext } from '../database/request-context';

const VALID_MINUTES = 10;

/** Exige que le mot de passe ait été redonné il y a peu, dans cette session (POST /auth/confirm-password). */
export async function assertRecentPassword(trx: Trx, ctx: RequestContext): Promise<void> {
  const { rows } = await sql`
    select 1 from platform.device_session
    where id = ${ctx.sessionId} and password_confirmed_at > now() - make_interval(mins => ${VALID_MINUTES})`.execute(trx);
  if (rows.length === 0) throw apiError.passwordConfirmationRequired();
}
