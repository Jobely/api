import { Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import { writeAudit } from '../audit/audit';
import type { ClientMeta } from '../auth/auth.service';
import { closeOtherSessions, lockAccount } from '../auth/close-sessions';
import { apiError } from '../common/api-error';
import { DbService, OWN_ACCOUNT, Trx } from '../database/db.service';
import type { RequestContext } from '../database/request-context';

export interface Device { id: string; label: string | null; company: string | null; since: Date; lastSeenAt: Date; current: boolean }
export interface LoginEvent { id: string; kind: 'login' | 'password_failed' | 'code_failed'; at: Date; label: string | null; ip: string | null }

const LOGINS_SHOWN = 30;

/** Ses propres appareils et connexions, toutes entreprises confondues. Un appareil est une famille de sessions. */
@Injectable()
export class DevicesService {
  constructor(private readonly db: DbService) {}

  list(ctx: RequestContext): Promise<{ devices: Device[]; logins: LoginEvent[] }> {
    return this.db.withContext(ctx, async (trx) => {
      const { rows: devices } = await sql<Device>`
        select * from (
          select distinct on (s.token_family) s.token_family as id, s.device_label as label, c.display_name as company, s.created_at as "lastSeenAt",
                 (select min(f.created_at) from platform.device_session f where f.token_family = s.token_family and f.user_id = s.user_id) as since,
                 s.id = ${ctx.sessionId} as current
          from platform.device_session s left join platform.list_user_companies(${ctx.userId}) c on c.company_id = s.company_id
          where s.user_id = ${ctx.userId} and s.revoked_at is null and s.expires_at > now()
          order by s.token_family, s.id = ${ctx.sessionId} desc, s.created_at desc
        ) d order by current desc, "lastSeenAt" desc, id`.execute(trx);
      const { rows: logins } = await sql<LoginEvent>`
        select id, kind, occurred_at as at, device_label as label, host(ip_address) as ip from platform.login_event
        where user_id = ${ctx.userId} order by id desc limit ${LOGINS_SHOWN}`.execute(trx);
      return { devices, logins };
    }, OWN_ACCOUNT);
  }

  /** Effet immédiat : la session est relue à chaque requête. */
  async disconnect(ctx: RequestContext, family: string, meta: ClientMeta): Promise<void> {
    await this.db.withContext(ctx, async (trx) => {
      await lockAccount(trx, ctx);
      const { rows: [device] } = await sql<{ current: boolean }>`
        select bool_or(id = ${ctx.sessionId}) as current from platform.device_session
        where user_id = ${ctx.userId} and token_family = ${family} and revoked_at is null having count(*) > 0`.execute(trx);
      if (!device) throw apiError.resourceNotFound();
      if (device.current) throw apiError.conflict('current_device', 'Pour cet appareil, utilisez la déconnexion.');
      await sql`select platform.revoke_session_family(${family}, 'disconnected')`.execute(trx);
      await this.audit(trx, ctx, 1, meta);
    }, OWN_ACCOUNT);
  }

  async disconnectOthers(ctx: RequestContext, meta: ClientMeta): Promise<void> {
    await this.db.withContext(ctx, async (trx) => {
      const count = await closeOtherSessions(trx, ctx, 'disconnected');
      if (count > 0) await this.audit(trx, ctx, count, meta);
    }, OWN_ACCOUNT);
  }

  private audit(trx: Trx, ctx: RequestContext, count: number, meta: ClientMeta): Promise<void> {
    return writeAudit(trx, ctx, {
      action: 'account.device_disconnected', resourceType: 'user_account', resourceId: ctx.userId, ip: meta.ip, userAgent: meta.userAgent,
      details: { count },
    });
  }
}
