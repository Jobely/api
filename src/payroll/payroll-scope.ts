import { Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import type { PermissionCode } from '../auth/permission.guard';
import { apiError } from '../common/api-error';
import { fromMinor, toMinor } from '../common/money';
import { mapPgError } from '../common/pg-error';
import { DbService, Trx } from '../database/db.service';
import type { RequestContext } from '../database/request-context';

export interface Meta { ip?: string; userAgent?: string }
/** `today` et `currentMonth` : dans le fuseau de l'entreprise. */
export interface Company { name: string; currency: string; digits: number; today: string; currentMonth: string }

/** Contrôles communs aux opérations de paie : droit sur toute l'entreprise, mois commencé, ou sa propre fiche. */
@Injectable()
export class PayrollScope {
  constructor(private readonly db: DbService) {}

  /** Le garde vérifie la possession du droit ; ici, qu'il vaut pour toute l'entreprise, et que le mois existe déjà. */
  async run<T>(ctx: RequestContext, permission: PermissionCode, month: string, action: (trx: Trx, company: Company) => Promise<T>): Promise<T> {
    return this.db.withContext(ctx, async (trx) => {
      await this.assertCompanyWide(trx, ctx, permission);
      const company = await this.company(trx, ctx);
      if (month > company.currentMonth) throw apiError.invalidField('month', 'notFuture');
      return action(trx, company);
    }).catch((e) => { throw mapPgError(e); });
  }

  async ownRun<T>(ctx: RequestContext, action: (trx: Trx, employeeId: string, company: Company) => Promise<T>): Promise<T> {
    return this.db.withContext(ctx, async (trx) => {
      const { rows } = await sql<{ id: string }>`select id from hr.employee where membership_id = ${ctx.membershipId}`.execute(trx);
      if (!rows[0]) throw apiError.employeeNotFound();
      return action(trx, rows[0].id, await this.company(trx, ctx));
    });
  }

  async assertCompanyWide(trx: Trx, ctx: RequestContext, permission: PermissionCode): Promise<void> {
    const { rows } = await sql<{ allowed: boolean }>`select iam.can_company(${ctx.membershipId}, ${permission}) as allowed`.execute(trx);
    if (!rows[0].allowed) throw apiError.permissionDenied();
  }

  private async company(trx: Trx, ctx: RequestContext): Promise<Company> {
    const { rows } = await sql<Company>`
      select c.display_name as name, c.default_currency as currency, coalesce(k.minor_digits, 2)::integer as digits,
             to_char(now() at time zone app.safe_timezone(c.default_timezone), 'YYYY-MM-DD') as today,
             to_char(now() at time zone app.safe_timezone(c.default_timezone), 'YYYY-MM') as "currentMonth"
      from platform.company c left join billing.currency k on k.code = c.default_currency where c.id = ${ctx.companyId}`.execute(trx);
    return rows[0];
  }
}

/** Montant saisi, dans la plus petite unité de la devise. */
export function minorOf(amount: string, { digits }: Company, field = 'amount'): number {
  const minor = toMinor(amount, digits);
  if (minor === null) throw apiError.invalidField(field, 'currencyDecimals');
  return minor;
}

export function money(minor: number | null | undefined, { digits }: Company): string | null {
  if (minor === null || minor === undefined) return null;
  return minor < 0 ? `-${fromMinor(-minor, digits)}` : fromMinor(minor, digits);
}
