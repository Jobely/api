import { Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import { writeAudit } from '../audit/audit';
import { apiError } from '../common/api-error';
import { mapPgError } from '../common/pg-error';
import { DbService, Trx } from '../database/db.service';
import type { RequestContext } from '../database/request-context';
import type { CreateEmployeeDto } from './dto/create-employee.dto';
import type { EmployeeStatus, ListEmployeesDto } from './dto/list-employees.dto';

export interface EmployeeSummary {
  id: string;
  firstName: string;
  lastName: string;
  jobTitle: string | null;
  status: EmployeeStatus;
  employeeNumber: string | null;
  workEmail: string | null;
  workPhone: string | null;
}
export interface EmployeeDetail extends EmployeeSummary {
  hiredOn: string | null; // AAAA-MM-JJ
  leftOn: string | null;
  hasAccount: boolean;
  establishment: { id: string; name: string } | null;
  department: { id: string; name: string } | null;
}

/** Colonnes communes : jamais de donnée privée (hr.employee_private) ni de rémunération. */
const summaryColumns = sql`
  e.id, e.first_name as "firstName", e.last_name as "lastName", e.job_title as "jobTitle", e.status,
  e.employee_number as "employeeNumber", e.work_email as "workEmail", e.work_phone as "workPhone"`;

const escapeLike = (term: string) => term.replace(/[\\%_]/g, '\\$&');

@Injectable()
export class EmployeesService {
  constructor(private readonly db: DbService) {}

  /** Collaborateurs du périmètre de l'appelant, triés par nom, avec pagination par curseur. */
  async list(ctx: RequestContext, q: ListEmployeesDto): Promise<{ items: EmployeeSummary[]; nextCursor: string | null }> {
    const filters = [q.status ? sql`e.status = ${q.status}` : sql`e.status <> 'archived'`];
    for (const term of (q.search ?? '').split(/\s+/).filter(Boolean)) {
      const like = `%${escapeLike(term)}%`;
      filters.push(sql`(e.first_name ilike ${like} or e.last_name ilike ${like}
        or e.work_email::text ilike ${like} or e.employee_number ilike ${like})`);
    }
    if (q.cursor) {
      filters.push(sql`(e.last_name, e.first_name, e.id) >
        (select c.last_name, c.first_name, c.id from hr.employee c where c.id = ${q.cursor})`);
    }

    const { rows } = await this.db.withContext(ctx, (trx) => sql<EmployeeSummary>`
      select ${summaryColumns} from hr.employee e
      where ${sql.join(filters, sql` and `)}
        and iam.can(${ctx.membershipId}, 'employees.view', e.id)
      order by e.last_name, e.first_name, e.id
      limit ${q.limit + 1}`.execute(trx));

    const items = rows.slice(0, q.limit);
    return { items, nextCursor: rows.length > q.limit ? items[items.length - 1].id : null };
  }

  /** Crée une fiche sans compte (« active »). La limite de la formule est contrôlée par la base, sous verrou. */
  async create(ctx: RequestContext, dto: CreateEmployeeDto, meta: { ip?: string; userAgent?: string }): Promise<EmployeeDetail> {
    const OUT_OF_SCOPE = Symbol('hors périmètre');
    try {
      return await this.db.withContext(ctx, async (trx) => {
        const { rows } = await sql<{ id: string }>`
          insert into hr.employee (company_id, first_name, last_name, job_title, work_email, work_phone, employee_number,
                                   hired_on, establishment_id, primary_department_id, status, created_by_membership_id)
          values (${ctx.companyId}, ${dto.firstName}, ${dto.lastName}, ${dto.jobTitle ?? null}, ${dto.workEmail ?? null},
                  ${dto.workPhone ?? null}, ${dto.employeeNumber ?? null}, ${dto.hiredOn ?? null}::date,
                  ${dto.establishmentId ?? null}::uuid, ${dto.departmentId ?? null}::uuid, 'active', ${ctx.membershipId})
          returning id`.execute(trx);
        const { id } = rows[0];
        // Un droit limité à un département ou un établissement ne permet de créer que dans celui-ci.
        const scope = await sql<{ ok: boolean }>`select iam.can(${ctx.membershipId}, 'employees.create', ${id}) as ok`.execute(trx);
        if (!scope.rows[0].ok) throw OUT_OF_SCOPE; // annule la création
        await writeAudit(trx, ctx, { action: 'employee.created', resourceType: 'employee', resourceId: id, ...meta });
        const { visible: _visible, ...detail } = (await this.findDetail(trx, ctx, id))!;
        return detail;
      });
    } catch (e) {
      if (e !== OUT_OF_SCOPE) throw mapPgError(e);
      await this.db.withContext(ctx, (trx) => writeAudit(trx, ctx, {
        action: 'access.denied', outcome: 'denied', ...meta, details: { permission: 'employees.create', reason: 'out_of_scope' },
      }));
      throw apiError.permissionDenied();
    }
  }

  /** Fiche d'un collaborateur. Hors périmètre : 404, sans révéler que la fiche existe, mais tentative auditée. */
  async get(ctx: RequestContext, id: string, meta: { ip?: string; userAgent?: string }): Promise<EmployeeDetail> {
    const employee = await this.db.withContext(ctx, async (trx) => {
      const row = await this.findDetail(trx, ctx, id);
      if (!row) return null;
      const { visible, ...detail } = row;
      if (visible) return detail;
      await writeAudit(trx, ctx, {
        action: 'access.denied', outcome: 'denied', resourceType: 'employee', resourceId: id, ...meta,
        details: { permission: 'employees.view', reason: 'out_of_scope' },
      });
      return null;
    });
    if (!employee) throw apiError.employeeNotFound();
    return employee;
  }

  private async findDetail(trx: Trx, ctx: RequestContext, id: string) {
    const { rows } = await sql<EmployeeDetail & { visible: boolean }>`
      select ${summaryColumns}, e.hired_on::text as "hiredOn", e.left_on::text as "leftOn",
             e.membership_id is not null as "hasAccount",
             case when s.id is not null then json_build_object('id', s.id, 'name', s.name) end as establishment,
             case when d.id is not null then json_build_object('id', d.id, 'name', d.name) end as department,
             iam.can(${ctx.membershipId}, 'employees.view', e.id) as visible
      from hr.employee e
      left join platform.establishment s on s.id = e.establishment_id and s.company_id = e.company_id
      left join org.department d on d.id = e.primary_department_id and d.company_id = e.company_id
      where e.id = ${id}`.execute(trx);
    return rows[0];
  }
}
