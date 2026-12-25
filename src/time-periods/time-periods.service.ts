import { Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import { writeAudit } from '../audit/audit';
import { apiError } from '../common/api-error';
import { mapPgError } from '../common/pg-error';
import { DbService, Trx } from '../database/db.service';
import type { RequestContext } from '../database/request-context';

/** Déclarations à traiter renvoyées avec le récapitulatif ; `pendingCount` donne le total. */
const MAX_PENDING = 100;

interface Person { id: string; firstName: string; lastName: string }
export interface MonthSummary {
  month: string; // AAAA-MM
  status: 'open' | 'closed';
  /** Le mois est terminé à l'heure de l'entreprise : condition pour clôturer. */
  ended: boolean;
  canClose: boolean;
  canReopen: boolean;
  /** Heures retenues (confirmées ou clôturées). */
  totalMinutes: number;
  pendingCount: number;
  employees: (Person & { minutes: number; pending: number })[];
  pending: { id: string; date: string; status: string; employee: Person }[]; // les plus anciennes d'abord
  history: { type: 'closed' | 'reopened'; at: Date; by: string | null; comment: string | null }[];
}

interface Meta { ip?: string; userAgent?: string }
type Permission = 'attendance.close_period' | 'attendance.reopen_period';

@Injectable()
export class TimePeriodsService {
  constructor(private readonly db: DbService) {}

  get(ctx: RequestContext, month: string, meta: Meta): Promise<MonthSummary> {
    return this.run(ctx, 'attendance.close_period', month, meta, async () => {});
  }

  /** Tout le mois ou rien : la base refuse s'il reste une déclaration non confirmée. */
  close(ctx: RequestContext, month: string, meta: Meta): Promise<MonthSummary> {
    return this.run(ctx, 'attendance.close_period', month, meta, async (trx, first) => {
      const { rows } = await sql<{ id: string }>`select worktime.close_month(${first}::date) as id`.execute(trx);
      await writeAudit(trx, ctx, { action: 'time_period.close', resourceType: 'time_period', resourceId: rows[0].id, ...meta, details: { month } });
    });
  }

  reopen(ctx: RequestContext, month: string, reason: string, meta: Meta): Promise<MonthSummary> {
    return this.run(ctx, 'attendance.reopen_period', month, meta, async (trx, first) => {
      const { rows } = await sql<{ id: string }>`select worktime.reopen_month(${first}::date, ${reason}) as id`.execute(trx);
      await writeAudit(trx, ctx, { action: 'time_period.reopen', resourceType: 'time_period', resourceId: rows[0].id, ...meta, details: { month } });
    });
  }

  /** Le garde vérifie la possession du droit ; ici, qu'il vaut pour toute l'entreprise. */
  private async run(ctx: RequestContext, permission: Permission, month: string, meta: Meta, action: (trx: Trx, first: string) => Promise<void>) {
    const result = await this.db.withContext(ctx, async (trx) => {
      const { rows } = await sql<{ allowed: boolean }>`select iam.can_company(${ctx.membershipId}, ${permission}) as allowed`.execute(trx);
      if (!rows[0].allowed) {
        await writeAudit(trx, ctx, { action: 'access.denied', outcome: 'denied', resourceType: 'time_period', ...meta, details: { permission, reason: 'out_of_scope', month } });
        return null;
      }
      await action(trx, `${month}-01`);
      return this.summary(trx, ctx, month);
    }).catch((e) => { throw mapPgError(e); });
    if (!result) throw apiError.permissionDenied();
    return result;
  }

  private async summary(trx: Trx, ctx: RequestContext, month: string): Promise<MonthSummary> {
    const first = sql`${`${month}-01`}::date`;
    const inMonth = sql`e.work_date >= ${first} and e.work_date < (${first} + interval '1 month')::date`;
    const { rows: [state] } = await sql<{ status: 'open' | 'closed' | null; ended: boolean; reopen: boolean }>`
      select (select p.status from worktime.time_period p where p.period @> ${first}) as status,
             worktime.month_ended(${first}) as ended, iam.can_company(${ctx.membershipId}, 'attendance.reopen_period') as reopen`.execute(trx);
    // Un collaborateur en poste sans aucune heure reste visible : un oubli se repère avant de clôturer.
    const employees = await sql<MonthSummary['employees'][number]>`
      select p.id, p.first_name as "firstName", p.last_name as "lastName",
             coalesce(sum(e.validated_minutes), 0)::integer as minutes,
             (count(e.id) filter (where e.status not in ('confirmed','closed')))::integer as pending
      from hr.employee p left join worktime.time_entry e on e.employee_id = p.id and ${inMonth}
      group by p.id
      having count(e.id) > 0 or (p.status <> 'archived' and (p.hired_on is null or p.hired_on < (${first} + interval '1 month')::date))
      order by p.last_name, p.first_name, p.id`.execute(trx);
    const pending = await sql<MonthSummary['pending'][number]>`
      select e.id, e.work_date::text as date, e.status,
             json_build_object('id', p.id, 'firstName', p.first_name, 'lastName', p.last_name) as employee
      from worktime.time_entry e join hr.employee p on p.id = e.employee_id
      where ${inMonth} and e.status not in ('confirmed','closed') order by e.started_at, e.id limit ${MAX_PENDING}`.execute(trx);
    const history = await sql<MonthSummary['history'][number]>`
      select ev.event_type as type, ev.created_at as at, ev.comment,
             (select h.first_name || ' ' || h.last_name from hr.employee h where h.membership_id = ev.actor_membership_id) as by
      from worktime.time_period_event ev join worktime.time_period p on p.id = ev.time_period_id
      where p.period @> ${first} order by ev.created_at`.execute(trx);

    const status = state.status ?? 'open';
    const pendingCount = employees.rows.reduce((sum, e) => sum + e.pending, 0);
    return {
      month, status, ended: state.ended,
      canClose: status === 'open' && state.ended && pendingCount === 0,
      canReopen: status === 'closed' && state.reopen,
      totalMinutes: employees.rows.reduce((sum, e) => sum + e.minutes, 0),
      pendingCount, employees: employees.rows, pending: pending.rows, history: history.rows,
    };
  }
}
