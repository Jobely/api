import { Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import { writeAudit } from '../audit/audit';
import type { PermissionCode } from '../auth/permission.guard';
import { apiError } from '../common/api-error';
import { mapPgError } from '../common/pg-error';
import { DbService, Trx } from '../database/db.service';
import type { RequestContext } from '../database/request-context';
import type { CreateEmployeeDto } from './dto/create-employee.dto';
import type { UpdateEmployeeDto } from './dto/update-employee.dto';
import { lockEmployeeInScope } from './employee-scope';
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

interface Meta { ip?: string; userAgent?: string }

/** Champs modifiables → colonnes. Toute autre propriété est rejetée par la validation. */
const UPDATABLE = {
  firstName: 'first_name', lastName: 'last_name', jobTitle: 'job_title', workEmail: 'work_email', workPhone: 'work_phone',
  employeeNumber: 'employee_number', hiredOn: 'hired_on', establishmentId: 'establishment_id', departmentId: 'primary_department_id',
} as const satisfies Partial<Record<keyof UpdateEmployeeDto, string>>;

/** Signale, pour annuler la transaction, une écriture qui sortirait du périmètre de l'appelant. */
const OUT_OF_SCOPE = Symbol('hors périmètre');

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
  async create(ctx: RequestContext, dto: CreateEmployeeDto, meta: Meta): Promise<EmployeeDetail> {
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
        await this.assertStillInScope(trx, ctx, id, 'employees.create');
        await writeAudit(trx, ctx, { action: 'employee.created', resourceType: 'employee', resourceId: id, ...meta });
        return this.detailAfterWrite(trx, ctx, id);
      });
    } catch (e) {
      return this.rejectWrite(ctx, e, 'employees.create', meta);
    }
  }

  /** Fiche d'un collaborateur. Hors périmètre : 404, sans révéler que la fiche existe, mais tentative auditée. */
  async get(ctx: RequestContext, id: string, meta: Meta): Promise<EmployeeDetail> {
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

  /** Modifie les champs fournis. Le statut n'est pas modifiable ici (voir archive et restore). */
  async update(ctx: RequestContext, id: string, dto: UpdateEmployeeDto, meta: Meta): Promise<EmployeeDetail> {
    const fields = (Object.keys(UPDATABLE) as (keyof typeof UPDATABLE)[]).filter((f) => dto[f] !== undefined);
    if (fields.length === 0) throw apiError.invalidField('body', 'isNotEmpty');
    const assignments = fields.map((f) => sql`${sql.ref(UPDATABLE[f])} = ${dto[f]}`);
    try {
      const detail = await this.db.withContext(ctx, async (trx) => {
        const employee = await lockEmployeeInScope(trx, ctx, id, 'employees.update', meta);
        if (!employee) return null;
        if (employee.status === 'archived') throw apiError.employeeArchived();
        await sql`update hr.employee set ${sql.join(assignments)} where id = ${id}`.execute(trx);
        // Une mutation vers un autre département exige le droit sur le département d'arrivée aussi.
        await this.assertStillInScope(trx, ctx, id, 'employees.update');
        await writeAudit(trx, ctx, { // noms des champs seulement, jamais leurs valeurs
          action: 'employee.updated', resourceType: 'employee', resourceId: id, ...meta, details: { fields: fields.join(',') },
        });
        return this.detailAfterWrite(trx, ctx, id);
      });
      if (!detail) throw apiError.employeeNotFound();
      return detail;
    } catch (e) {
      return this.rejectWrite(ctx, e, 'employees.update', meta);
    }
  }

  /**
   * Archive une fiche (aucune suppression) : l'accès est coupé, les sessions, rôles et invitations sont
   * révoqués, et la place de la formule est libérée.
   */
  async archive(ctx: RequestContext, id: string, leftOn: string | undefined, meta: Meta): Promise<EmployeeDetail> {
    const detail = await this.db.withContext(ctx, async (trx) => {
      // Sérialise les archivages d'une entreprise : deux propriétaires ne peuvent pas s'archiver l'un l'autre.
      const company = await sql<{ today: string }>`
        select (now() at time zone default_timezone)::date::text as today
        from platform.company where id = ${ctx.companyId} for no key update`.execute(trx);
      const { today } = company.rows[0];
      if (leftOn && leftOn > today) throw apiError.invalidField('leftOn', 'maxToday');

      const employee = await lockEmployeeInScope(trx, ctx, id, 'employees.archive', meta);
      if (!employee) return null;
      if (employee.status === 'archived') throw apiError.employeeArchived();
      const membershipId = employee.membership_id;
      if (membershipId === ctx.membershipId) throw apiError.cannotArchiveSelf();
      if (membershipId) await this.endMembership(trx, ctx, membershipId);

      await sql`update platform.invitation set revoked_at = now()
                where employee_id = ${id} and accepted_at is null and revoked_at is null`.execute(trx);
      // Sans date fournie : aujourd'hui, ou aucune date si la personne n'avait pas encore commencé.
      await sql`update hr.employee set status = 'archived', archived_at = now(),
                  left_on = coalesce(${leftOn ?? null}::date, case when hired_on > ${today}::date then null else ${today}::date end)
                where id = ${id}`.execute(trx);
      await writeAudit(trx, ctx, {
        action: 'employee.archived', resourceType: 'employee', resourceId: id, ...meta, details: { hadAccount: membershipId !== null },
      });
      return this.detailAfterWrite(trx, ctx, id);
    }).catch((e) => { throw mapPgError(e); });
    if (!detail) throw apiError.employeeNotFound();
    return detail;
  }

  /**
   * Réintègre un collaborateur archivé, dans la limite de la formule (contrôlée par la base).
   * Son compte retrouve l'accès avec le seul rôle « employee » : ses anciens droits ne reviennent pas.
   */
  async restore(ctx: RequestContext, id: string, meta: Meta): Promise<EmployeeDetail> {
    const detail = await this.db.withContext(ctx, async (trx) => {
      const employee = await lockEmployeeInScope(trx, ctx, id, 'employees.archive', meta);
      if (!employee) return null;
      if (employee.status !== 'archived') throw apiError.employeeNotArchived();
      await sql`update hr.employee set status = 'active', archived_at = null, left_on = null where id = ${id}`.execute(trx);
      if (employee.membership_id) {
        const { rows } = await sql`
          update platform.membership set status = 'active', activated_at = now(), deactivated_at = null
          where id = ${employee.membership_id} and status = 'left' returning id`.execute(trx);
        if (rows.length > 0) {
          await sql`insert into iam.role_assignment (company_id, membership_id, role_id, scope_type, granted_by_membership_id)
                    select ${ctx.companyId}, ${employee.membership_id}, r.id, 'company', ${ctx.membershipId}
                    from iam.role r where r.is_system and r.code = 'employee'`.execute(trx);
        }
      }
      await writeAudit(trx, ctx, { action: 'employee.restored', resourceType: 'employee', resourceId: id, ...meta });
      return this.detailAfterWrite(trx, ctx, id);
    }).catch((e) => { throw mapPgError(e); });
    if (!detail) throw apiError.employeeNotFound();
    return detail;
  }

  // ------------------------------------------------------------------ interne
  /** Met fin à une appartenance. Révoquer le rôle du dernier propriétaire est refusé par la base (JB011). */
  private async endMembership(trx: Trx, ctx: RequestContext, membershipId: string): Promise<void> {
    const owners = await sql<{ membership_id: string }>`
      select ra.membership_id from iam.role_assignment ra join iam.role r on r.id = ra.role_id
      where r.is_system and r.code = 'company_owner' and ra.membership_id in (${membershipId}, ${ctx.membershipId})
        and ra.revoked_at is null and ra.valid_from <= current_date
        and (ra.valid_to is null or ra.valid_to >= current_date)`.execute(trx);
    const isOwner = (m: string) => owners.rows.some((o) => o.membership_id === m);
    if (isOwner(membershipId) && !isOwner(ctx.membershipId)) throw apiError.ownerProtected();

    await sql`update iam.role_assignment set revoked_at = now() where membership_id = ${membershipId} and revoked_at is null`.execute(trx);
    await sql`update iam.permission_grant set revoked_at = now() where membership_id = ${membershipId} and revoked_at is null`.execute(trx);
    await sql`update platform.membership set status = 'left', deactivated_at = now() where id = ${membershipId}`.execute(trx);
    // Sans cela, une ancienne session redeviendrait valable après une réintégration.
    await sql`select platform.revoke_session_family(f.token_family, 'membership_ended')
              from (select distinct token_family from platform.device_session
                    where membership_id = ${membershipId} and revoked_at is null) f`.execute(trx);
  }

  private async assertStillInScope(trx: Trx, ctx: RequestContext, id: string, permission: PermissionCode): Promise<void> {
    const { rows } = await sql<{ ok: boolean }>`select iam.can(${ctx.membershipId}, ${permission}, ${id}) as ok`.execute(trx);
    if (!rows[0].ok) throw OUT_OF_SCOPE;
  }

  /** Après l'annulation d'une écriture : audite la sortie de périmètre, sinon traduit l'erreur PostgreSQL. */
  private async rejectWrite(ctx: RequestContext, e: unknown, permission: PermissionCode, meta: Meta): Promise<never> {
    if (e !== OUT_OF_SCOPE) throw mapPgError(e);
    await this.db.withContext(ctx, (trx) => writeAudit(trx, ctx, {
      action: 'access.denied', outcome: 'denied', ...meta, details: { permission, reason: 'out_of_scope' },
    }));
    throw apiError.permissionDenied();
  }

  private async detailAfterWrite(trx: Trx, ctx: RequestContext, id: string): Promise<EmployeeDetail> {
    const { visible: _visible, ...detail } = (await this.findDetail(trx, ctx, id))!;
    return detail;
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
