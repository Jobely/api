import { Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import { writeAudit } from '../audit/audit';
import { apiError } from '../common/api-error';
import { DbService } from '../database/db.service';
import type { RequestContext } from '../database/request-context';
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

  /** Fiche d'un collaborateur. Hors périmètre : 404, sans révéler que la fiche existe, mais tentative auditée. */
  async get(ctx: RequestContext, id: string, meta: { ip?: string; userAgent?: string }): Promise<EmployeeDetail> {
    const employee = await this.db.withContext(ctx, async (trx) => {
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
      if (!rows[0]) return null;
      const { visible, ...detail } = rows[0];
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
}
