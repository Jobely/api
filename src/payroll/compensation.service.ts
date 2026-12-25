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
import { lockEmployeeInScope } from '../employees/employee-scope';
import type { ChangeCompensationDto, CompensationType, CreateCompensationDto } from './dto/compensation.dto';
import { PayrollCrypto } from './payroll-crypto';

/** Contenu chiffré d'une version. */
interface Parameters { amountMinor: string; reason?: string }

export interface CompensationVersion {
  amount: string | null; // null : bénévole
  effectiveFrom: string;
  reason: string | null;
  recordedAt: Date;
  by: string | null;
}
export interface Compensation {
  id: string;
  type: CompensationType;
  label: string | null;
  currency: string | null;
  hoursBased: boolean; // seule la rémunération à l'heure dépend des heures déclarées
  startsOn: string;
  endedOn: string | null;
  neverApplied: boolean; // saisie par erreur
  current: CompensationVersion | null; // null : pas encore commencée, ou terminée
  history: CompensationVersion[]; // de la date d'effet la plus récente à la plus ancienne
}
export interface EmployeeCompensation {
  employee: { id: string; firstName: string; lastName: string };
  canEdit: boolean;
  currency: string;
  items: Compensation[];
}
/** Vue d'ensemble : la nature des rémunérations, jamais les montants. */
export interface CompensationOverview {
  id: string;
  firstName: string;
  lastName: string;
  jobTitle: string | null;
  types: CompensationType[]; // vide : rien n'est encore défini
}

interface Meta { ip?: string; userAgent?: string }
interface Company { currency: string; digits: number; today: string }

@Injectable()
export class CompensationService {
  constructor(private readonly db: DbService, private readonly crypto: PayrollCrypto) {}

  async list(ctx: RequestContext): Promise<{ items: CompensationOverview[] }> {
    return this.db.withContext(ctx, async (trx) => {
      const { today } = await this.company(trx, ctx);
      const { rows: people } = await sql<Omit<CompensationOverview, 'types'>>`
        select e.id, e.first_name as "firstName", e.last_name as "lastName", e.job_title as "jobTitle"
        from hr.employee e where e.status <> 'archived' and iam.can(${ctx.membershipId}, 'payroll.estimate.view', e.id)
        order by e.last_name, e.first_name, e.id`.execute(trx);
      const { rows } = await this.db.asPayroll(trx, () => sql<{ employee: string; type: CompensationType }>`
        select distinct employee_id as employee, compensation_type as type from payroll.compensation_arrangement
        where ended_on is null or ended_on >= ${today}::date order by type`.execute(trx));
      return { items: people.map((p) => ({ ...p, types: rows.filter((r) => r.employee === p.id).map((r) => r.type) })) };
    });
  }

  /** Montants compris : chaque consultation est journalisée. */
  get(ctx: RequestContext, employeeId: string, meta: Meta): Promise<EmployeeCompensation> {
    return this.inScope(ctx, employeeId, 'payroll.estimate.view', meta, async (trx) => {
      await writeAudit(trx, ctx, { action: 'compensation.view', resourceType: 'employee', resourceId: employeeId, ...meta });
    });
  }

  create(ctx: RequestContext, employeeId: string, dto: CreateCompensationDto, meta: Meta): Promise<EmployeeCompensation> {
    const paid = dto.type !== 'volunteer';
    if (paid && dto.amount === undefined) throw apiError.invalidField('amount', 'isNotEmpty');
    if (!paid && dto.amount !== undefined) throw apiError.invalidField('amount', 'isEmpty');
    return this.inScope(ctx, employeeId, 'compensation.configure', meta, async (trx, company) => {
      await assertRecentPassword(trx, ctx);
      const parameters = dto.amount === undefined ? null : this.parameters(dto.amount, dto.reason, company);
      const id = await this.db.asPayroll(trx, async () => {
        const { rows } = await sql<{ id: string }>`
          insert into payroll.compensation_arrangement (company_id, employee_id, label, compensation_type, currency, is_hours_based, created_by_membership_id)
          values (${ctx.companyId}, ${employeeId}, ${dto.label ?? null}, ${dto.type}, ${paid ? company.currency : null}, ${dto.type === 'hourly'}, ${ctx.membershipId})
          returning id`.execute(trx);
        await this.addVersion(trx, ctx, rows[0].id, 1, dto.effectiveFrom, parameters);
        return rows[0].id;
      });
      await this.auditChange(trx, ctx, 'compensation.created', employeeId, id, meta, { type: dto.type, from: dto.effectiveFrom });
    });
  }

  /** Nouveau montant à partir d'une date, passée ou future. L'ancien reste dans l'historique. */
  change(ctx: RequestContext, employeeId: string, id: string, dto: ChangeCompensationDto, meta: Meta): Promise<EmployeeCompensation> {
    return this.inScope(ctx, employeeId, 'compensation.configure', meta, async (trx, company) => {
      await assertRecentPassword(trx, ctx);
      const parameters = this.parameters(dto.amount, dto.reason, company);
      await this.db.asPayroll(trx, async () => {
        const item = await this.lock(trx, employeeId, id);
        if (item.type === 'volunteer') throw apiError.invalidField('amount', 'isEmpty');
        if (dto.effectiveFrom < item.startsOn) throw apiError.invalidField('effectiveFrom', 'notBeforeStart');
        await this.addVersion(trx, ctx, id, item.versions + 1, dto.effectiveFrom, parameters);
      });
      await this.auditChange(trx, ctx, 'compensation.changed', employeeId, id, meta, { from: dto.effectiveFrom });
    });
  }

  end(ctx: RequestContext, employeeId: string, id: string, endedOn: string | undefined, meta: Meta): Promise<EmployeeCompensation> {
    return this.inScope(ctx, employeeId, 'compensation.configure', meta, async (trx) => {
      await assertRecentPassword(trx, ctx);
      await this.db.asPayroll(trx, async () => {
        const item = await this.lock(trx, employeeId, id);
        if (endedOn && endedOn < item.startsOn) throw apiError.invalidField('endedOn', 'notBeforeStart');
        await sql`update payroll.compensation_arrangement
                  set status = 'ended', ended_on = coalesce(${endedOn ?? null}::date, ${item.startsOn}::date - 1) where id = ${id}`.execute(trx);
      });
      await this.auditChange(trx, ctx, 'compensation.ended', employeeId, id, meta, { on: endedOn ?? null });
    });
  }

  // ------------------------------------------------------------------ interne
  /** Vérifie le droit sur la personne, exécute l'action, puis renvoie ses rémunérations à jour. */
  private async inScope(
    ctx: RequestContext, employeeId: string, permission: PermissionCode, meta: Meta, action: (trx: Trx, company: Company) => Promise<void>,
  ): Promise<EmployeeCompensation> {
    const result = await this.db.withContext(ctx, async (trx) => {
      if (!await lockEmployeeInScope(trx, ctx, employeeId, permission, meta)) return null;
      const company = await this.company(trx, ctx);
      await action(trx, company);
      return this.load(trx, ctx, employeeId, company);
    }).catch((e) => { throw mapPgError(e); });
    if (!result) throw apiError.employeeNotFound();
    return result;
  }

  private async company(trx: Trx, ctx: RequestContext): Promise<Company> {
    const { rows } = await sql<Company>`
      select c.default_currency as currency, coalesce(k.minor_digits, 2)::integer as digits,
             (now() at time zone app.safe_timezone(c.default_timezone))::date::text as today
      from platform.company c left join billing.currency k on k.code = c.default_currency where c.id = ${ctx.companyId}`.execute(trx);
    return rows[0];
  }

  private parameters(amount: string, reason: string | undefined, { digits }: Company): Parameters {
    const minor = toMinor(amount, digits);
    if (minor === null) throw apiError.invalidField('amount', 'currencyDecimals');
    if (minor === 0) throw apiError.invalidField('amount', 'min');
    return { amountMinor: String(minor), reason };
  }

  private async addVersion(trx: Trx, ctx: RequestContext, id: string, no: number, from: string, parameters: Parameters | null): Promise<void> {
    const box = parameters && this.crypto.encrypt(parameters, versionContext(ctx, id, no, from));
    await sql`insert into payroll.compensation_arrangement_version
        (company_id, arrangement_id, version_no, effective_from, parameters_enc, key_id, created_by_membership_id)
      values (${ctx.companyId}, ${id}, ${no}, ${from}::date, ${box?.data ?? null}, ${box?.keyId ?? null}, ${ctx.membershipId})`.execute(trx);
  }

  /** L'appelant tient déjà la fiche : deux changements simultanés ne peuvent pas prendre le même numéro. */
  private async lock(trx: Trx, employeeId: string, id: string): Promise<{ type: CompensationType; startsOn: string; versions: number }> {
    const { rows } = await sql<{ type: CompensationType; status: string; startsOn: string; versions: number }>`
      select a.compensation_type as type, a.status, min(v.effective_from)::text as "startsOn", count(*)::integer as versions
      from payroll.compensation_arrangement a join payroll.compensation_arrangement_version v on v.arrangement_id = a.id
      where a.id = ${id} and a.employee_id = ${employeeId} group by a.id`.execute(trx);
    if (!rows[0]) throw apiError.resourceNotFound();
    if (rows[0].status === 'ended') throw apiError.conflict('compensation_ended', 'Cette rémunération est arrêtée.');
    return rows[0];
  }

  /** Dates et nature seulement : jamais de montant dans l'audit. */
  private auditChange(trx: Trx, ctx: RequestContext, action: string, employeeId: string, id: string, meta: Meta, details: Record<string, string | null>) {
    return writeAudit(trx, ctx, { action, resourceType: 'employee', resourceId: employeeId, ...meta, details: { ...details, compensationId: id } });
  }

  private async load(trx: Trx, ctx: RequestContext, employeeId: string, { currency, digits, today }: Company): Promise<EmployeeCompensation> {
    const { rows: [person] } = await sql<EmployeeCompensation['employee'] & { canEdit: boolean }>`
      select e.id, e.first_name as "firstName", e.last_name as "lastName",
             iam.can(${ctx.membershipId}, 'compensation.configure', e.id)
               and (e.membership_id is distinct from ${ctx.membershipId}::uuid or iam.is_owner(${ctx.membershipId})) as "canEdit"
      from hr.employee e where e.id = ${employeeId}`.execute(trx);
    const { rows } = await this.db.asPayroll(trx, () => sql<Row>`
      select a.id, a.compensation_type as type, a.label, a.currency, a.is_hours_based as "hoursBased", a.ended_on::text as "endedOn",
             v.version_no as no, v.effective_from::text as "effectiveFrom", v.parameters_enc as data, v.key_id as "keyId", v.created_at as "recordedAt",
             (select p.first_name || ' ' || p.last_name from hr.employee p where p.membership_id = v.created_by_membership_id) as by
      from payroll.compensation_arrangement a join payroll.compensation_arrangement_version v on v.arrangement_id = a.id
      where a.employee_id = ${employeeId}
      order by a.ended_on desc nulls first, a.created_at, a.id, v.effective_from desc, v.version_no desc`.execute(trx));

    const items: Compensation[] = [];
    for (const r of rows) {
      const p = r.data && this.crypto.decrypt<Parameters>(r.data, r.keyId!, versionContext(ctx, r.id, r.no, r.effectiveFrom));
      const version: CompensationVersion = {
        amount: p ? fromMinor(p.amountMinor, digits) : null, effectiveFrom: r.effectiveFrom, reason: p?.reason ?? null, recordedAt: r.recordedAt, by: r.by,
      };
      let item = items.at(-1);
      if (item?.id !== r.id) {
        item = {
          id: r.id, type: r.type, label: r.label, currency: r.currency, hoursBased: r.hoursBased, startsOn: r.effectiveFrom, endedOn: r.endedOn,
          neverApplied: false, current: null, history: [],
        };
        items.push(item);
      }
      // Triées de la plus récente à la plus ancienne : la première déjà commencée est celle qui s'applique.
      const ended = r.endedOn !== null && r.endedOn < today;
      if (!item.current && !ended && r.effectiveFrom <= today) item.current = version;
      item.history.push(version);
      item.startsOn = r.effectiveFrom;
      item.neverApplied = r.endedOn !== null && r.endedOn < item.startsOn;
    }
    const { canEdit, ...employee } = person;
    return { employee, canEdit, currency, items };
  }
}

interface Row {
  id: string; type: CompensationType; label: string | null; currency: string | null; hoursBased: boolean; endedOn: string | null;
  no: number; effectiveFrom: string; data: Buffer | null; keyId: string | null; recordedAt: Date; by: string | null;
}

const versionContext = (ctx: RequestContext, id: string, no: number, from: string) => `compensation:${ctx.companyId}:${id}:${no}:${from}`;
