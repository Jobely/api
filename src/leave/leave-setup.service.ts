import { Injectable } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { sql } from 'kysely';
import { writeAudit } from '../audit/audit';
import { apiError } from '../common/api-error';
import { shownName } from '../common/lang';
import { mapPgError } from '../common/pg-error';
import { DbService, Trx } from '../database/db.service';
import type { RequestContext } from '../database/request-context';
import type { CreateLeaveTypeDto, HolidayDto, UpdateLeaveTypeDto } from './dto/leave.dto';

export interface LeaveTypeSettings {
  id: string;
  name: string;
  isPaid: boolean;
  requiresBalance: boolean;
  needsApproval: boolean;
  overdraw: 'warn' | 'block';
  daysPerMonth: number | null;
  maxDaysBack: number | null;
  isConfidential: boolean;
  isActive: boolean;
}
export interface LeaveSettings { workingDays: number[]; types: LeaveTypeSettings[] }
export interface Holiday { id: string; date: string; name: string; halfDay: boolean }

interface Meta { ip?: string; userAgent?: string }

/** Champs modifiables → colonnes. */
const COLUMNS = {
  name: 'name', isPaid: 'is_paid', requiresBalance: 'requires_balance', needsApproval: 'needs_approval', overdraw: 'overdraw',
  daysPerMonth: 'days_per_month', maxDaysBack: 'max_days_back', isConfidential: 'is_confidential', isActive: 'is_active',
} as const satisfies Record<keyof Omit<LeaveTypeSettings, 'id'>, string>;

/** Organisation des congés, choisie par l'entreprise : types d'absence, jours décomptés, jours fériés. */
@Injectable()
export class LeaveSetupService {
  constructor(private readonly db: DbService) {}

  settings(ctx: RequestContext, meta: Meta): Promise<LeaveSettings> {
    return this.manage(ctx, meta, (trx) => this.load(trx));
  }

  setPolicy(ctx: RequestContext, workingDays: number[], meta: Meta): Promise<LeaveSettings> {
    return this.manage(ctx, meta, async (trx) => {
      const days = [...workingDays].sort();
      await sql`update absence.leave_policy set working_days = ${days}::smallint[]`.execute(trx);
      await writeAudit(trx, ctx, { action: 'leave.policy_update', ...meta, details: { workingDays: days.join(',') } });
      return this.load(trx);
    });
  }

  createType(ctx: RequestContext, dto: CreateLeaveTypeDto, meta: Meta): Promise<LeaveSettings> {
    return this.manage(ctx, meta, async (trx) => {
      if (dto.daysPerMonth !== null && !dto.requiresBalance) throw apiError.invalidField('daysPerMonth', 'requiresBalance');
      const { rows } = await sql<{ id: string }>`
        insert into absence.leave_type (company_id, code, name, is_paid, requires_balance, needs_approval, overdraw, days_per_month, max_days_back, is_confidential)
        values (${ctx.companyId}, ${`custom-${randomUUID()}`}, ${dto.name}, ${dto.isPaid}, ${dto.requiresBalance}, ${dto.needsApproval}, ${dto.overdraw},
                ${dto.daysPerMonth}, ${dto.maxDaysBack}, ${dto.isConfidential}) returning id`.execute(trx);
      await writeAudit(trx, ctx, { action: 'leave.type_create', resourceType: 'leave_type', resourceId: rows[0].id, ...meta });
      return this.load(trx);
    });
  }

  /** Les soldes déjà acquis ne changent pas ; un nouveau taux vaut à partir du mois en cours. */
  updateType(ctx: RequestContext, id: string, dto: UpdateLeaveTypeDto, meta: Meta): Promise<LeaveSettings> {
    return this.manage(ctx, meta, async (trx) => {
      const { rows } = await sql<{ requires_balance: boolean; days_per_month: string | null }>`
        select requires_balance, days_per_month from absence.leave_type where id = ${id} for update`.execute(trx);
      if (!rows[0]) return null;
      const next = { ...dto };
      // Sans solde, plus rien à créditer.
      if (dto.requiresBalance === false && dto.daysPerMonth === undefined) next.daysPerMonth = null;
      if (next.daysPerMonth != null && !(dto.requiresBalance ?? rows[0].requires_balance)) throw apiError.invalidField('daysPerMonth', 'requiresBalance');
      const fields = (Object.keys(COLUMNS) as (keyof typeof COLUMNS)[]).filter((k) => next[k] !== undefined);
      if (fields.length > 0) {
        await sql`update absence.leave_type set ${sql.join(fields.map((k) => sql`${sql.ref(COLUMNS[k])} = ${next[k]}`))} where id = ${id}`.execute(trx);
        await writeAudit(trx, ctx, { action: 'leave.type_update', resourceType: 'leave_type', resourceId: id, ...meta, details: { fields: fields.join(',') } });
      }
      return this.load(trx);
    });
  }

  /** Visible de tous : chacun prépare ses demandes avec. */
  async holidays(ctx: RequestContext, year: number): Promise<{ items: Holiday[] }> {
    return this.db.withContext(ctx, (trx) => this.loadHolidays(trx, year));
  }

  addHoliday(ctx: RequestContext, dto: HolidayDto, meta: Meta): Promise<{ items: Holiday[] }> {
    return this.manage(ctx, meta, async (trx) => {
      const { rows } = await sql<{ id: string }>`
        insert into absence.holiday (company_id, calendar_id, holiday_on, name, is_half_day)
        select company_id, id, ${dto.date}::date, ${dto.name}, ${dto.halfDay} from absence.holiday_calendar where establishment_id is null
        returning id`.execute(trx);
      await writeAudit(trx, ctx, { action: 'leave.holiday_add', resourceType: 'holiday', resourceId: rows[0].id, ...meta, details: { date: dto.date } });
      return this.loadHolidays(trx, Number(dto.date.slice(0, 4)));
    });
  }

  async removeHoliday(ctx: RequestContext, id: string, meta: Meta): Promise<void> {
    await this.manage(ctx, meta, async (trx) => {
      const { rows } = await sql<{ date: string }>`delete from absence.holiday where id = ${id} returning holiday_on::text as date`.execute(trx);
      if (!rows[0]) return null;
      await writeAudit(trx, ctx, { action: 'leave.holiday_remove', resourceType: 'holiday', resourceId: id, ...meta, details: { date: rows[0].date } });
      return true;
    });
  }

  /** Ces réglages valent pour toute l'entreprise : un droit limité à un département ne suffit pas. `null` : introuvable. */
  private async manage<T>(ctx: RequestContext, meta: Meta, action: (trx: Trx) => Promise<T | null>): Promise<T> {
    const result = await this.db.withContext(ctx, async (trx) => {
      const { rows } = await sql<{ allowed: boolean }>`select iam.can_company(${ctx.membershipId}, 'leave.manage_types') as allowed`.execute(trx);
      if (rows[0].allowed) return action(trx);
      await writeAudit(trx, ctx, { action: 'access.denied', outcome: 'denied', ...meta, details: { permission: 'leave.manage_types', reason: 'out_of_scope' } });
      return 'denied' as const;
    }).catch((e) => { throw mapPgError(e); });
    if (result === 'denied') throw apiError.permissionDenied();
    if (result === null) throw apiError.resourceNotFound();
    return result;
  }

  private async load(trx: Trx): Promise<LeaveSettings> {
    const policy = await sql<{ days: number[] }>`select working_days as days from absence.leave_policy`.execute(trx);
    const types = await sql<LeaveTypeSettings>`
      select t.id, ${shownName('leave', 't')} as name, is_paid as "isPaid", requires_balance as "requiresBalance", needs_approval as "needsApproval", overdraw,
             days_per_month::float8 as "daysPerMonth", max_days_back as "maxDaysBack", is_confidential as "isConfidential", is_active as "isActive"
      from absence.leave_type t order by is_active desc, sort_order, 2`.execute(trx);
    return { workingDays: policy.rows[0].days, types: types.rows };
  }

  private async loadHolidays(trx: Trx, year: number): Promise<{ items: Holiday[] }> {
    const { rows } = await sql<Holiday>`
      select h.id, h.holiday_on::text as date, h.name, h.is_half_day as "halfDay"
      from absence.holiday h join absence.holiday_calendar c on c.id = h.calendar_id and c.establishment_id is null
      where h.holiday_on >= make_date(${year}, 1, 1) and h.holiday_on < make_date(${year + 1}, 1, 1) order by h.holiday_on`.execute(trx);
    return { items: rows };
  }
}
