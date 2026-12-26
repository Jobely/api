import { Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import { writeAudit } from '../audit/audit';
import { apiError } from '../common/api-error';
import { shownName } from '../common/lang';
import { mapPgError } from '../common/pg-error';
import { DbService, Trx } from '../database/db.service';
import type { RequestContext } from '../database/request-context';
import { lockEmployeeInScope } from '../employees/employee-scope';
import type { AdjustBalanceDto } from './dto/leave.dto';

const MAX_MOVEMENTS = 50;

export interface LeaveBalances {
  employeeId: string;
  /** L'utilisateur connecté peut corriger ces soldes. */
  canAdjust: boolean;
  /** `pendingDays` : jours réservés par les demandes en attente, pas encore retirés de `days`. */
  balances: { typeId: string; name: string; days: number; pendingDays: number; daysPerMonth: number | null }[];
  /** Du plus récent au plus ancien. */
  movements: { id: string; type: string; typeName: string; days: number; date: string; reason: string | null; by: string | null }[];
}

interface Meta { ip?: string; userAgent?: string }

/** Le solde est la somme de mouvements jamais modifiés : crédits mensuels, congés pris, corrections motivées. */
@Injectable()
export class LeaveBalancesService {
  constructor(private readonly db: DbService) {}

  /** Ses propres soldes, ou ceux d'un collaborateur pour qui peut les corriger (RH, propriétaire). */
  async get(ctx: RequestContext, employeeId: string | undefined, meta: Meta): Promise<LeaveBalances> {
    const result = await this.db.withContext(ctx, async (trx) => {
      const own = await trx.selectFrom('hr.employee').select('id').where('membership_id', '=', ctx.membershipId).executeTakeFirst();
      const id = employeeId ?? own?.id;
      if (!id) return null;
      if (id !== own?.id && !await lockEmployeeInScope(trx, ctx, id, 'leave.adjust_balance', meta)) return null;
      return this.load(trx, ctx, id);
    });
    if (!result) throw apiError.employeeNotFound();
    return result;
  }

  /** Aussi après un départ : le solde final se corrige, par exemple une fois les jours payés. */
  async adjust(ctx: RequestContext, dto: AdjustBalanceDto, meta: Meta): Promise<LeaveBalances> {
    const result = await this.db.withContext(ctx, async (trx) => {
      const employee = await lockEmployeeInScope(trx, ctx, dto.employeeId, 'leave.adjust_balance', meta);
      if (!employee) return null;
      const type = await sql`select 1 from absence.leave_type where id = ${dto.typeId} and requires_balance and is_active`.execute(trx);
      if (type.rows.length === 0) throw apiError.invalidField('typeId', 'exists');
      const { rows } = await sql<{ id: string }>`
        insert into absence.leave_ledger_entry (company_id, employee_id, leave_type_id, entry_type, quantity, effective_on, reason, created_by_membership_id)
        select ${ctx.companyId}, ${dto.employeeId}, ${dto.typeId}, 'adjustment', ${dto.days},
               (now() at time zone app.safe_timezone(default_timezone))::date, ${dto.reason}, ${ctx.membershipId}
        from platform.company where id = ${ctx.companyId} returning id`.execute(trx);
      await writeAudit(trx, ctx, {
        action: 'leave.balance_adjust', resourceType: 'employee', resourceId: dto.employeeId, ...meta,
        details: { movementId: rows[0].id, own: employee.membership_id === ctx.membershipId },
      });
      return this.load(trx, ctx, dto.employeeId);
    }).catch((e) => { throw mapPgError(e); });
    if (!result) throw apiError.employeeNotFound();
    return result;
  }

  private async load(trx: Trx, ctx: RequestContext, employeeId: string): Promise<LeaveBalances> {
    const { rows: [access] } = await sql<{ can: boolean }>`
      select iam.can(${ctx.membershipId}, 'leave.adjust_balance', e.id)
             and (e.membership_id is distinct from ${ctx.membershipId}::uuid or iam.is_owner(${ctx.membershipId})) as can
      from hr.employee e where e.id = ${employeeId}`.execute(trx);
    const balances = await sql<LeaveBalances['balances'][number]>`
      select lt.id as "typeId", ${shownName('leave', 'lt')} as name, coalesce(b.balance, 0)::float8 as days,
             (coalesce(b.balance, 0) - absence.available_days(${employeeId}, lt.id))::float8 as "pendingDays", lt.days_per_month::float8 as "daysPerMonth"
      from absence.leave_type lt left join absence.leave_balance b on b.leave_type_id = lt.id and b.employee_id = ${employeeId}
      where lt.requires_balance and lt.is_active order by lt.sort_order, 2`.execute(trx);
    const movements = await sql<LeaveBalances['movements'][number]>`
      select l.id, case when l.is_departure then 'departure' else l.entry_type end as type, ${shownName('leave', 'lt')} as "typeName", l.quantity::float8 as days,
             l.effective_on::text as date, case when l.entry_type = 'reversal' then app.shown_text('reason.departure', l.reason) when not l.is_departure then l.reason end as reason,
             (select p.first_name || ' ' || p.last_name from hr.employee p where p.membership_id = l.created_by_membership_id) as by
      from absence.leave_ledger_entry l join absence.leave_type lt on lt.id = l.leave_type_id
      where l.employee_id = ${employeeId} order by l.effective_on desc, l.created_at desc limit ${MAX_MOVEMENTS}`.execute(trx);
    return { employeeId, canAdjust: access.can, balances: balances.rows, movements: movements.rows };
  }
}
