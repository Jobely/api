import { Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import { writeAudit } from '../audit/audit';
import { apiError } from '../common/api-error';
import { shownName } from '../common/lang';
import { mapPgError } from '../common/pg-error';
import { DbService, Trx } from '../database/db.service';
import type { RequestContext } from '../database/request-context';
import type { LimitCarryOverDto } from './dto/leave.dto';

export interface YearEnd {
  year: number;
  types: {
    id: string;
    name: string;
    /** Année terminée et décembre crédité : des jours peuvent être retirés. */
    ended: boolean;
    /** `days` : solde au 31 décembre ; `excess` : jours au-delà de `keepDays`. */
    employees: { id: string; firstName: string; lastName: string; days: number; excess: number }[];
  }[];
}

interface Meta { ip?: string; userAgent?: string }

/** Tout solde est reporté d'office. Retirer des jours est un choix de l'entreprise, jamais une tâche automatique. */
@Injectable()
export class LeaveYearEndService {
  constructor(private readonly db: DbService) {}

  get(ctx: RequestContext, year: number, keepDays: number | undefined, meta: Meta): Promise<YearEnd> {
    return this.manage(ctx, meta, (trx) => this.load(trx, year, keepDays));
  }

  limit(ctx: RequestContext, year: number, dto: LimitCarryOverDto, meta: Meta): Promise<YearEnd> {
    return this.manage(ctx, meta, async (trx) => {
      const { rows } = await sql<{ n: number }>`
        select absence.limit_carry_over(${year}, ${dto.typeId}, ${dto.keepDays}, ${dto.employeeIds}::uuid[], ${dto.reason}) as n`.execute(trx);
      await writeAudit(trx, ctx, {
        action: 'leave.carry_over_limit', resourceType: 'leave_type', resourceId: dto.typeId, ...meta,
        details: { year, keepDays: dto.keepDays, employees: rows[0].n },
      });
      return this.load(trx, year, dto.keepDays);
    });
  }

  /** Vaut pour toute l'entreprise : un droit limité à un département ne suffit pas. */
  private async manage<T>(ctx: RequestContext, meta: Meta, action: (trx: Trx) => Promise<T>): Promise<T> {
    const result = await this.db.withContext(ctx, async (trx) => {
      const { rows } = await sql<{ allowed: boolean }>`select iam.can_company(${ctx.membershipId}, 'leave.adjust_balance') as allowed`.execute(trx);
      if (rows[0].allowed) return { value: await action(trx) };
      await writeAudit(trx, ctx, { action: 'access.denied', outcome: 'denied', ...meta, details: { permission: 'leave.adjust_balance', reason: 'out_of_scope' } });
      return null;
    }).catch((e) => { throw mapPgError(e); });
    if (!result) throw apiError.permissionDenied();
    return result.value;
  }

  private async load(trx: Trx, year: number, keepDays: number | undefined): Promise<YearEnd> {
    const { rows } = await sql<YearEnd['types'][number]>`
      select t.id, ${shownName('leave', 't')} as name, absence.year_ended(${year}, t.id) as ended,
             coalesce((select json_agg(json_build_object('id', e.id, 'firstName', e.first_name, 'lastName', e.last_name,
                                                         'days', y.days::float8, 'excess', y.excess::float8) order by e.last_name, e.first_name, e.id)
                       from absence.year_end(${year}, t.id, ${keepDays ?? null}::numeric) y join hr.employee e on e.id = y.employee_id), '[]'::json) as employees
      from absence.leave_type t where t.requires_balance and t.is_active order by t.sort_order, 2`.execute(trx);
    return { year, types: rows };
  }
}
