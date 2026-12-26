import { Injectable } from '@nestjs/common';
import { RawBuilder, sql } from 'kysely';
import { writeAudit } from '../audit/audit';
import { apiError } from '../common/api-error';
import { shownName } from '../common/lang';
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
  /** `absences` : jours d'absence accordés dans le mois, par type ; `typeName` est `null` si le type est confidentiel. */
  employees: (Person & { minutes: number; pending: number; absences: { typeName: string | null; isPaid: boolean; days: number }[] })[];
  /** Demandes d'absence encore en attente sur ce mois : à traiter de préférence avant de clôturer, sans l'empêcher. */
  pendingAbsences: number;
  /** Une absence de ce mois a été ajoutée ou annulée depuis sa clôture. */
  absencesChanged: boolean;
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
             (count(e.id) filter (where e.status not in ('confirmed','closed')))::integer as pending,
             coalesce(a.items::text, '[]')::json as absences
      from hr.employee p left join worktime.time_entry e on e.employee_id = p.id and ${inMonth}
      left join lateral (${this.absences(ctx, first)}) a on true
      group by p.id, a.items::text
      having count(e.id) > 0 or a.items::text is not null or (p.status <> 'archived' and (p.hired_on is null or p.hired_on < (${first} + interval '1 month')::date))
      order by p.last_name, p.first_name, p.id`.execute(trx);
    const inMonthAbsence = sql`r.starts_on < (${first} + interval '1 month')::date and r.ends_on >= ${first}`;
    const { rows: [leave] } = await sql<{ pendingAbsences: number; absencesChanged: boolean }>`
      select (select count(*) from absence.leave_request r where r.status = 'pending' and ${inMonthAbsence})::integer as "pendingAbsences",
             exists (select 1 from worktime.time_period p join absence.leave_request_event ev on ev.created_at > p.closed_at
                     join absence.leave_request r on r.id = ev.leave_request_id
                     where p.status = 'closed' and p.period @> ${first} and ${inMonthAbsence}
                       and (ev.event_type in ('declared','recorded','approved')
                            or ev.event_type = 'canceled' and exists (select 1 from absence.leave_request_event g where g.leave_request_id = r.id
                                                                       and g.event_type in ('declared','recorded','approved')))) as "absencesChanged"`.execute(trx);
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
      pendingCount, ...leave, employees: employees.rows, pending: pending.rows, history: history.rows,
    };
  }
  /** Absences accordées d'un collaborateur `p` dans le mois : seulement les jours de ce mois, jusqu'à son départ. */
  private absences(ctx: RequestContext, first: RawBuilder<unknown>) {
    return sql`
      select json_agg(json_build_object('typeName', x.name, 'isPaid', x.is_paid, 'days', x.days) order by x.sort_order, x.name) as items
      from (select case when not t.is_confidential or iam.can(${ctx.membershipId}, 'leave.adjust_balance', p.id) then ${shownName('leave', 't')} end as name,
                   t.is_paid, min(t.sort_order) as sort_order,
                   sum(case when r.starts_on >= ${first} and r.ends_on <= b.last then r.quantity
                            else absence.count_days(r.company_id, greatest(r.starts_on, ${first}), least(r.ends_on, b.last),
                                                    r.starts_half_day and r.starts_on >= ${first}, r.ends_half_day and r.ends_on <= b.last) end)::float8 as days
            from absence.leave_request r join absence.leave_type t on t.id = r.leave_type_id
            cross join lateral (select least((${first} + interval '1 month')::date - 1, p.left_on) as last) b
            where r.employee_id = p.id and r.status = 'approved' and r.starts_on <= b.last and r.ends_on >= ${first}
            group by 1, 2) x where x.days > 0`;
  }
}
