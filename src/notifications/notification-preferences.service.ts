import { Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import { DbService, Trx } from '../database/db.service';
import type { RequestContext } from '../database/request-context';
import { NOTIFICATION_CATEGORIES, NotificationCategory } from './notify';

export type NotificationPreferences = Record<NotificationCategory, boolean>;

/** Ce qui fait sonner ses propres téléphones, sur toutes ses connexions. Tout est actif au départ. */
@Injectable()
export class NotificationPreferencesService {
  constructor(private readonly db: DbService) {}

  get(ctx: RequestContext): Promise<NotificationPreferences> {
    return this.db.withContext(ctx, (trx) => this.load(trx, ctx));
  }

  set(ctx: RequestContext, wanted: NotificationPreferences): Promise<NotificationPreferences> {
    const muted = NOTIFICATION_CATEGORIES.filter((c) => !wanted[c]);
    return this.db.withContext(ctx, async (trx) => {
      await sql`select platform.mute_notifications(${sql.val(muted)}::text[])`.execute(trx);
      return this.load(trx, ctx);
    });
  }

  private async load(trx: Trx, ctx: RequestContext): Promise<NotificationPreferences> {
    const { rows: [m] } = await sql<{ muted: string[] }>`select muted_notifications as muted from platform.membership where id = ${ctx.membershipId}`.execute(trx);
    return Object.fromEntries(NOTIFICATION_CATEGORIES.map((c) => [c, !m.muted.includes(c)])) as NotificationPreferences;
  }
}
