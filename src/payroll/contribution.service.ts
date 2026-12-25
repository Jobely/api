import { Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import { writeAudit } from '../audit/audit';
import type { PermissionCode } from '../auth/permission.guard';
import { assertRecentPassword } from '../auth/recent-password';
import { apiError } from '../common/api-error';
import { fromMinor, toMinor } from '../common/money';
import { mapPgError } from '../common/pg-error';
import { DbService, Trx } from '../database/db.service';
import type { RequestContext } from '../database/request-context';
import type { ContributionDto } from './dto/contribution.dto';
import type { CompensationType } from './dto/compensation.dto';

/** Nombre libre ; au-delà, c'est une erreur ou un abus. */
const MAX_CONTRIBUTIONS = 100;
/** Pourcentages : trois décimales au plus, conservées en millièmes. */
const PERCENT_DIGITS = 3;
const MAX_PERCENT = 100_000;

interface Person { id: string; firstName: string; lastName: string }
export interface ContributionVersion {
  from: string; // AAAA-MM
  name: string;
  mode: 'percent' | 'fixed';
  employee: string | null;
  employer: string | null;
  ceiling: string | null;
  types: CompensationType[];
  includeBonuses: boolean;
  excluded: Person[];
  recordedAt: Date;
  by: string | null;
}
export interface Contribution {
  id: string;
  endedFrom: string | null; // premier mois où elle ne s'applique plus
  neverApplied: boolean;
  current: ContributionVersion | null; // null : pas encore commencée, ou arrêtée
  history: ContributionVersion[]; // de la date d'effet la plus récente à la plus ancienne
}
export interface Contributions { currency: string; items: Contribution[] }

interface Meta { ip?: string; userAgent?: string }
interface Company { currency: string; digits: number; currentMonth: string }
interface Values { employee: number | null; employer: number | null; ceiling: number | null }

/** Cotisations de l'entreprise. Aucun taux n'est fourni ni conseillé par Jobely. */
@Injectable()
export class ContributionService {
  constructor(private readonly db: DbService) {}

  list(ctx: RequestContext): Promise<Contributions> {
    return this.run(ctx, 'payroll.estimate.view', (trx, company) => this.load(trx, company));
  }

  create(ctx: RequestContext, dto: ContributionDto, meta: Meta): Promise<Contributions> {
    return this.write(ctx, dto, null, meta, async (trx) => {
      const { rows } = await sql<{ id: string }>`insert into payroll.contribution (company_id, created_by_membership_id) values (${ctx.companyId}, ${ctx.membershipId}) returning id`.execute(trx);
      return { id: rows[0].id, no: 1 };
    });
  }

  change(ctx: RequestContext, id: string, dto: ContributionDto, meta: Meta): Promise<Contributions> {
    return this.write(ctx, dto, id, meta, async (trx) => {
      const { startsOn, versions } = await this.open(trx, id);
      if (dto.from < startsOn) throw apiError.invalidField('from', 'notBeforeStart');
      return { id, no: versions + 1 };
    });
  }

  /** À partir du premier mois compris, ou avant : saisie par erreur, jamais appliquée. */
  end(ctx: RequestContext, id: string, from: string, meta: Meta): Promise<Contributions> {
    return this.run(ctx, 'payroll.validate', async (trx, company) => {
      await assertRecentPassword(trx, ctx);
      await this.db.asPayroll(trx, async () => {
        await this.lock(trx, ctx);
        await this.open(trx, id);
        await sql`update payroll.contribution set ended_from = ${`${from}-01`}::date where id = ${id}`.execute(trx);
      });
      await writeAudit(trx, ctx, { action: 'payroll.contribution.ended', resourceType: 'contribution', resourceId: id, ...meta, details: { from } });
      return this.load(trx, company);
    });
  }

  // ------------------------------------------------------------------ interne
  private write(
    ctx: RequestContext, dto: ContributionDto, id: string | null, meta: Meta, target: (trx: Trx) => Promise<{ id: string; no: number }>,
  ): Promise<Contributions> {
    return this.run(ctx, 'payroll.validate', async (trx, company) => {
      await assertRecentPassword(trx, ctx);
      const values = this.values(dto, company);
      const { rows: [found] } = await sql<{ count: number }>`select count(*)::integer as count from hr.employee where id = any(${dto.excluded}::uuid[])`.execute(trx);
      if (found.count !== dto.excluded.length) throw apiError.invalidField('excluded', 'unknownEmployee');
      const saved = await this.db.asPayroll(trx, async () => {
        await this.lock(trx, ctx);
        await this.assertFree(trx, dto.name, id);
        const next = await target(trx);
        const percent = dto.mode === 'percent';
        const share = (v: number | null, wanted: boolean) => (v === null || !wanted ? null : percent ? fromMinor(v, PERCENT_DIGITS) : v);
        const { rows: [version] } = await sql<{ id: string }>`
          insert into payroll.contribution_version (company_id, contribution_id, version_no, effective_from, name, mode, employee_percent, employer_percent,
            employee_minor, employer_minor, ceiling_minor, currency, base_types, include_bonuses, created_by_membership_id)
          values (${ctx.companyId}, ${next.id}, ${next.no}, ${`${dto.from}-01`}::date, ${dto.name}, ${dto.mode}, ${share(values.employee, percent)}, ${share(values.employer, percent)},
            ${share(values.employee, !percent)}, ${share(values.employer, !percent)}, ${values.ceiling}, ${company.currency}, ${dto.types}::text[], ${dto.includeBonuses}, ${ctx.membershipId})
          returning id`.execute(trx);
        await sql`insert into payroll.contribution_exclusion (company_id, version_id, employee_id)
                  select ${ctx.companyId}, ${version.id}, unnest(${dto.excluded}::uuid[])`.execute(trx);
        return next;
      });
      await writeAudit(trx, ctx, {
        action: saved.no === 1 ? 'payroll.contribution.created' : 'payroll.contribution.changed', resourceType: 'contribution', resourceId: saved.id, ...meta,
        details: { from: dto.from, mode: dto.mode, excluded: dto.excluded.length },
      });
      return this.load(trx, company);
    });
  }

  /** Une seule façon de compter à la fois, au moins une part, et des valeurs que la devise admet. */
  private values(dto: ContributionDto, { digits }: Company): Values {
    const percent = dto.mode === 'percent';
    if (dto.employee === undefined && dto.employer === undefined) throw apiError.invalidField('employee', 'isNotEmpty');
    if (!percent && dto.ceiling !== undefined) throw apiError.invalidField('ceiling', 'isEmpty');
    const read = (field: 'employee' | 'employer' | 'ceiling', asPercent: boolean): number | null => {
      const text = dto[field];
      if (text === undefined) return null;
      const value = toMinor(text, asPercent ? PERCENT_DIGITS : digits);
      if (value === null) throw apiError.invalidField(field, 'currencyDecimals');
      if (value === 0) throw apiError.invalidField(field, 'min');
      if (asPercent && value > MAX_PERCENT) throw apiError.invalidField(field, 'max');
      return value;
    };
    return { employee: read('employee', percent), employer: read('employer', percent), ceiling: read('ceiling', false) };
  }

  private async run<T>(ctx: RequestContext, permission: PermissionCode, action: (trx: Trx, company: Company) => Promise<T>): Promise<T> {
    return this.db.withContext(ctx, async (trx) => {
      const { rows: [right] } = await sql<{ allowed: boolean }>`select iam.can_company(${ctx.membershipId}, ${permission}) as allowed`.execute(trx);
      if (!right.allowed) throw apiError.permissionDenied();
      const { rows: [company] } = await sql<Company>`
        select c.default_currency as currency, coalesce(k.minor_digits, 2)::integer as digits,
               to_char(now() at time zone app.safe_timezone(c.default_timezone), 'YYYY-MM') as "currentMonth"
        from platform.company c left join billing.currency k on k.code = c.default_currency where c.id = ${ctx.companyId}`.execute(trx);
      return action(trx, company);
    }).catch((e) => { throw mapPgError(e); });
  }

  /** Le même verrou que les paies : une validation ne peut pas figer des règles à moitié changées. */
  private lock(trx: Trx, ctx: RequestContext) {
    return sql`select payroll.lock_payroll(${ctx.companyId})`.execute(trx);
  }

  private async open(trx: Trx, id: string): Promise<{ startsOn: string; versions: number }> {
    const { rows } = await sql<{ ended: boolean; startsOn: string; versions: number }>`
      select c.ended_from is not null as ended, to_char(min(v.effective_from), 'YYYY-MM') as "startsOn", count(*)::integer as versions
      from payroll.contribution c join payroll.contribution_version v on v.contribution_id = c.id where c.id = ${id} group by c.id`.execute(trx);
    if (!rows[0]) throw apiError.resourceNotFound();
    if (rows[0].ended) throw apiError.conflict('contribution_ended', 'Cette cotisation est arrêtée.');
    return rows[0];
  }

  /** Deux cotisations en cours ne portent pas le même nom. */
  private async assertFree(trx: Trx, name: string, id: string | null): Promise<void> {
    const { rows } = await sql<{ id: string; name: string }>`
      select distinct on (c.id) c.id, v.name from payroll.contribution c join payroll.contribution_version v on v.contribution_id = c.id
      where c.ended_from is null order by c.id, v.version_no desc`.execute(trx);
    const others = rows.filter((r) => r.id !== id);
    if (others.some((r) => r.name.toLowerCase() === name.toLowerCase())) throw apiError.conflict('contribution_name_taken', 'Une cotisation porte déjà ce nom.');
    if (id === null && others.length >= MAX_CONTRIBUTIONS) throw apiError.conflict('too_many_lines', 'Trop de cotisations.');
  }

  private async load(trx: Trx, { currency, digits, currentMonth }: Company): Promise<Contributions> {
    const { rows } = await this.db.asPayroll(trx, () => sql<Row>`
      select c.id, to_char(c.ended_from, 'YYYY-MM') as "endedFrom", to_char(v.effective_from, 'YYYY-MM') as "from", v.name, v.mode,
             trim_scale(v.employee_percent)::text as "employeePercent", trim_scale(v.employer_percent)::text as "employerPercent",
             v.employee_minor::text as "employeeMinor", v.employer_minor::text as "employerMinor", v.ceiling_minor::text as ceiling,
             v.base_types as types, v.include_bonuses as "includeBonuses", v.created_at as "recordedAt",
             (select p.first_name || ' ' || p.last_name from hr.employee p where p.membership_id = v.created_by_membership_id) as by,
             coalesce((select jsonb_agg(jsonb_build_object('id', e.id, 'firstName', e.first_name, 'lastName', e.last_name) order by e.last_name, e.first_name, e.id)
                       from payroll.contribution_exclusion x join hr.employee e on e.id = x.employee_id where x.version_id = v.id), '[]'::jsonb) as excluded
      from payroll.contribution c join payroll.contribution_version v on v.contribution_id = c.id
      order by c.created_at, c.id, v.effective_from desc, v.version_no desc`.execute(trx));
    const items: Contribution[] = [];
    const money = (minor: string | null) => (minor === null ? null : fromMinor(minor, digits));
    for (const { id, endedFrom, employeePercent, employerPercent, employeeMinor, employerMinor, ceiling, ...rest } of rows) {
      const version: ContributionVersion = { ...rest, employee: employeePercent ?? money(employeeMinor), employer: employerPercent ?? money(employerMinor), ceiling: money(ceiling) };
      let item = items.at(-1);
      if (item?.id !== id) items.push(item = { id, endedFrom, neverApplied: false, current: null, history: [] });
      if (!item.current && version.from <= currentMonth && (endedFrom === null || endedFrom > currentMonth)) item.current = version;
      item.history.push(version);
      item.neverApplied = endedFrom !== null && endedFrom <= version.from;
    }
    return { currency, items };
  }
}

interface Row extends Omit<ContributionVersion, 'employee' | 'employer'> {
  id: string; endedFrom: string | null;
  employeePercent: string | null; employerPercent: string | null; employeeMinor: string | null; employerMinor: string | null;
}
