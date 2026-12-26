import { Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import { apiError } from '../common/api-error';
import { DbService } from '../database/db.service';
import type { RequestContext } from '../database/request-context';
import type { AuditCategory, ListAuditDto } from './dto/audit.dto';
import { writeAudit } from './audit';

/** Premier mot du code d'une action → rubrique du journal. Un mot inconnu n'est rangé nulle part, mais reste visible. */
const CATEGORIES: Record<string, AuditCategory> = {
  access: 'access', account: 'access', security: 'access', assistant: 'access',
  roles: 'roles',
  payroll: 'payroll', compensation: 'payroll',
  time_entry: 'hours', time_period: 'hours', work_category: 'hours', reports: 'hours',
  leave: 'leave',
  employee: 'team', group: 'team', invitation: 'team', reminders: 'team', data_request: 'team',
  payment: 'subscription', subscription: 'subscription', company: 'subscription',
};

interface Person { id: string; firstName: string; lastName: string }
export interface JournalEntry {
  id: string;
  at: Date;
  action: string;
  category: AuditCategory | null;
  outcome: 'success' | 'denied' | 'failure';
  /** `null` : opération automatique, ou faite par l'équipe Jobely. */
  actor: Person | null;
  /** Collaborateur concerné, si ce n'est pas l'auteur. */
  about: Person | null;
}

/**
 * Journal d'audit de l'entreprise. `details` n'est jamais renvoyé. Consulter sa propre paie n'est pas une opération
 * à surveiller : c'est enregistré, mais pas affiché.
 */
@Injectable()
export class AuditJournalService {
  constructor(private readonly db: DbService) {}

  async list(ctx: RequestContext, q: ListAuditDto, meta: { ip?: string; userAgent?: string }): Promise<{ items: JournalEntry[]; nextCursor: string | null }> {
    const result = await this.db.withContext(ctx, async (trx) => {
      // Le journal couvre toute l'entreprise : un droit limité à un département ne suffit pas.
      const { rows: [r] } = await sql<{ allowed: boolean }>`select iam.can_company(${ctx.membershipId}, 'audit.view') as allowed`.execute(trx);
      if (!r.allowed) {
        await writeAudit(trx, ctx, { action: 'access.denied', outcome: 'denied', ...meta, details: { permission: 'audit.view', reason: 'out_of_scope' } });
        return null;
      }
      const prefixes = Object.keys(CATEGORIES).filter((k) => CATEGORIES[k] === q.category);
      const person = (alias: string) => sql`case when ${sql.ref(`${alias}.id`)} is not null then json_build_object(
        'id', ${sql.ref(`${alias}.id`)}, 'firstName', ${sql.ref(`${alias}.first_name`)}, 'lastName', ${sql.ref(`${alias}.last_name`)}) end`;
      const { rows } = await sql<Omit<JournalEntry, 'category'>>`
        select l.id, l.occurred_at as at, l.action, l.outcome, ${person('a')} as actor, ${person('t')} as about
        from audit.audit_log l
        left join hr.employee a on a.membership_id = l.actor_membership_id
        left join hr.employee t on l.resource_type = 'employee' and t.id = l.resource_id and t.id is distinct from a.id
        where l.action <> 'payroll.own.view'
          and ${q.category ? sql`split_part(l.action, '.', 1) in (${sql.join(prefixes)})` : sql`true`}
          and ${q.cursor ? sql`l.id < ${q.cursor}::bigint` : sql`true`}
        order by l.id desc limit ${q.limit + 1}`.execute(trx);
      const items = rows.slice(0, q.limit).map((e) => ({ ...e, category: CATEGORIES[e.action.split('.')[0]] ?? null }));
      return { items, nextCursor: rows.length > q.limit ? items[items.length - 1].id : null };
    });
    if (!result) throw apiError.permissionDenied();
    return result;
  }
}
