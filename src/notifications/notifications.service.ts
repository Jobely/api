import { Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import { apiError } from '../common/api-error';
import { shownName } from '../common/lang';
import { DbService, Trx } from '../database/db.service';
import type { RequestContext } from '../database/request-context';
import type { ListNotificationsDto } from './dto/notification.dto';
import type { NotificationData, NotificationKind } from './notify';

export interface NotificationItem {
  id: string;
  kind: NotificationKind;
  at: Date;
  read: boolean;
  /** Événements regroupés dans cette notification. */
  count: number;
  /** `null` : le destinataire lui-même, ou plusieurs personnes. */
  person: { id: string; firstName: string; lastName: string } | null;
  subjectId: string | null;
  data: NotificationData;
  /** Responsabilités dont il est question (`data.roles`), dans la langue du lecteur. */
  roleNames: string[];
}

/** Ses propres notifications : la base ne laisse pas lire celles des autres. Le texte est écrit par l'application. */
@Injectable()
export class NotificationsService {
  constructor(private readonly db: DbService) {}

  list(ctx: RequestContext, q: ListNotificationsDto): Promise<{ unread: number; items: NotificationItem[]; nextCursor: string | null }> {
    return this.db.withContext(ctx, async (trx) => {
      const after = q.cursor ? sql`and (n.created_at, n.id) < (select c.created_at, c.id from platform.notification c where c.id = ${q.cursor})` : sql``;
      const { rows } = await sql<NotificationItem>`
        select n.id, n.kind, n.created_at as at, n.read_at is not null as read, n.occurrences as count, n.subject_id as "subjectId", n.payload as data,
               array(select ${shownName('role', 'r')} from jsonb_array_elements_text(n.payload->'roles') with ordinality as p (code, pos)
                     join iam.role r on r.code = p.code order by p.pos) as "roleNames",
               case when e.id is not null then json_build_object('id', e.id, 'firstName', e.first_name, 'lastName', e.last_name) end as person
        from platform.notification n left join hr.employee e on e.id = n.employee_id
        where ${q.unread ? sql`n.read_at is null` : sql`true`} ${after}
        order by n.created_at desc, n.id desc limit ${q.limit + 1}`.execute(trx);
      const items = rows.slice(0, q.limit);
      return { unread: await this.unread(trx), items, nextCursor: rows.length > q.limit ? items[items.length - 1].id : null };
    });
  }

  count(ctx: RequestContext): Promise<{ unread: number }> {
    return this.db.withContext(ctx, async (trx) => ({ unread: await this.unread(trx) }));
  }

  read(ctx: RequestContext, id: string): Promise<{ unread: number }> {
    return this.db.withContext(ctx, async (trx) => {
      const { rows } = await sql`select 1 from platform.notification where id = ${id}`.execute(trx);
      if (rows.length === 0) throw apiError.resourceNotFound();
      await sql`update platform.notification set read_at = now() where id = ${id} and read_at is null`.execute(trx);
      return { unread: await this.unread(trx) };
    });
  }

  readAll(ctx: RequestContext, lastId: string): Promise<{ unread: number }> {
    return this.db.withContext(ctx, async (trx) => {
      await sql`update platform.notification n set read_at = now() from platform.notification l
        where l.id = ${lastId} and n.read_at is null and (n.created_at, n.id) <= (l.created_at, l.id)`.execute(trx);
      return { unread: await this.unread(trx) };
    });
  }

  private async unread(trx: Trx): Promise<number> {
    const { rows } = await sql<{ n: number }>`select count(*)::integer as n from platform.notification where read_at is null`.execute(trx);
    return rows[0].n;
  }
}
