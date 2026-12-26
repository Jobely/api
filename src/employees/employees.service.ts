import { Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import { writeAudit } from '../audit/audit';
import type { PermissionCode } from '../auth/permission.guard';
import { apiError } from '../common/api-error';
import { shownName } from '../common/lang';
import { mapPgError } from '../common/pg-error';
import { DbService, Trx } from '../database/db.service';
import type { RequestContext } from '../database/request-context';
import { notify } from '../notifications/notify';
import type { CreateEmployeeDto } from './dto/create-employee.dto';
import type { UpdateEmployeeDto } from './dto/update-employee.dto';
import { lockEmployeeInScope } from './employee-scope';
import { endReportingLines, setReportingLine } from './reporting-line';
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
  hasAccount: boolean;
}
export interface EmployeeDetail extends EmployeeSummary {
  hiredOn: string | null; // AAAA-MM-JJ
  leftOn: string | null;
  manager: { id: string; firstName: string; lastName: string } | null; // responsable direct
  establishment: { id: string; name: string } | null;
  department: { id: string; name: string } | null;
}

/** Ce qu'un départ à cette date fera aux congés. */
export interface DeparturePreview {
  leftOn: string | null; // null : la personne n'a pas encore commencé
  /** Demandes en attente et absences accordées après le départ : annulées, jours rendus. */
  pendingRequests: number;
  futureAbsences: number;
  /** Soldes à la date de départ, dernier mois au prorata ; `null` : l'utilisateur ne gère pas les soldes. */
  balances: { typeId: string; name: string; days: number }[] | null;
}

/** Colonnes communes : jamais de donnée privée (hr.employee_private) ni de rémunération. */
const summaryColumns = sql`
  e.id, e.first_name as "firstName", e.last_name as "lastName", e.job_title as "jobTitle", e.status,
  e.employee_number as "employeeNumber", e.work_email as "workEmail", e.work_phone as "workPhone",
  e.membership_id is not null as "hasAccount"`;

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

  /** Mêmes calculs que l'archivage (absence.settle_departure), sans rien écrire. */
  async departure(ctx: RequestContext, id: string, leftOn: string | undefined, meta: Meta): Promise<DeparturePreview> {
    const preview = await this.db.withContext(ctx, async (trx) => {
      const employee = await lockEmployeeInScope(trx, ctx, id, 'employees.archive', meta);
      if (!employee) return null;
      if (employee.status === 'archived') throw apiError.employeeArchived();
      const { rows: [d] } = await sql<{ left: string; started: boolean; future: boolean; early: boolean; seesBalances: boolean }>`
        select coalesce(${leftOn ?? null}::date, least(c.today, e.hired_on - 1), c.today)::text as left, e.hired_on is null or e.hired_on <= c.today as started,
               coalesce(${leftOn ?? null}::date > c.today, false) as future, coalesce(${leftOn ?? null}::date < e.hired_on, false) as early,
               iam.can(${ctx.membershipId}, 'leave.adjust_balance', e.id) as "seesBalances"
        from hr.employee e cross join lateral (
          select (now() at time zone app.safe_timezone(p.default_timezone))::date as today from platform.company p where p.id = e.company_id) c
        where e.id = ${id}`.execute(trx);
      if (d.future) throw apiError.invalidField('leftOn', 'maxToday');
      if (d.early) throw apiError.invalidField('leftOn', 'notBeforeHiredOn');
      const { rows: [counts] } = await sql<{ pendingRequests: number; futureAbsences: number }>`
        select (count(*) filter (where status = 'pending'))::integer as "pendingRequests",
               (count(*) filter (where status = 'approved'))::integer as "futureAbsences"
        from absence.departure_cancels(${id}, ${d.left}::date)`.execute(trx);
      const balances = d.seesBalances ? (await sql<{ typeId: string; name: string; days: number }>`
        select t.id as "typeId", ${shownName('leave', 't')} as name,
               (coalesce((select sum(l.quantity) from absence.leave_ledger_entry l
                          where l.employee_id = ${id} and l.leave_type_id = t.id
                            and (l.leave_request_id is null or l.leave_request_id not in (select x.id from absence.departure_cancels(${id}, ${d.left}::date) x))), 0)
                + coalesce((select c.days from absence.departure_correction(${id}, ${d.left}::date) c where c.leave_type_id = t.id), 0))::float8 as days
        from absence.leave_type t where t.requires_balance and t.is_active order by t.sort_order, 2`.execute(trx)).rows : null;
      return { leftOn: leftOn ?? (d.started ? d.left : null), ...counts, balances };
    });
    if (!preview) throw apiError.employeeNotFound();
    return preview;
  }

  /**
   * Archive une fiche (aucune suppression) : l'accès est coupé, les sessions, rôles et invitations sont
   * révoqués, et la place de la formule est libérée. La base solde aussi ses congés (absence.settle_departure).
   */
  async archive(ctx: RequestContext, id: string, leftOn: string | undefined, meta: Meta): Promise<EmployeeDetail> {
    const detail = await this.db.withContext(ctx, async (trx) => {
      // Sérialise les archivages d'une entreprise : deux propriétaires ne peuvent pas s'archiver l'un l'autre.
      const today = await this.lockCompany(trx, ctx);
      if (leftOn && leftOn > today) throw apiError.invalidField('leftOn', 'maxToday');

      const employee = await lockEmployeeInScope(trx, ctx, id, 'employees.archive', meta);
      if (!employee) return null;
      if (employee.status === 'archived') throw apiError.employeeArchived();
      const membershipId = employee.membership_id;
      if (membershipId === ctx.membershipId) throw apiError.cannotArchiveSelf();
      if (membershipId) await this.endMembership(trx, ctx, membershipId);
      await endReportingLines(trx, ctx, id);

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

  /** Nomme (ou retire, avec null) le responsable direct, qui pourra contrôler les heures de ce collaborateur. */
  async setManager(ctx: RequestContext, id: string, managerId: string | null, meta: Meta): Promise<EmployeeDetail> {
    const detail = await this.db.withContext(ctx, async (trx) => {
      await this.lockCompany(trx, ctx); // deux nominations simultanées ne peuvent pas former une boucle
      const employee = await lockEmployeeInScope(trx, ctx, id, 'organization.manage', meta);
      if (!employee) return null;
      if (employee.status === 'archived') throw apiError.employeeArchived();
      const { rows } = await sql<{ manager: string | null }>`
        select (select manager_employee_id from org.reporting_line where employee_id = ${id} and valid_during @> current_date) as manager`.execute(trx);
      const previous = rows[0].manager;
      if (previous === managerId) return this.detailAfterWrite(trx, ctx, id);
      if (managerId) await this.assertCanManage(trx, ctx, id, managerId, meta);
      await setReportingLine(trx, ctx, id, managerId);
      await writeAudit(trx, ctx, {
        action: 'employee.manager_changed', resourceType: 'employee', resourceId: id, ...meta, details: { from: previous, to: managerId },
      });
      if (managerId) {
        await notify(trx, { to: { employee: id }, kind: 'team.manager_changed', about: managerId });
        await notify(trx, { to: { employee: managerId }, kind: 'team.member_assigned', about: id });
      }
      return this.detailAfterWrite(trx, ctx, id);
    }).catch((e) => { throw mapPgError(e); });
    if (!detail) throw apiError.employeeNotFound();
    return detail;
  }

  // ------------------------------------------------------------------ interne
  private async assertCanManage(trx: Trx, ctx: RequestContext, employeeId: string, managerId: string, meta: Meta): Promise<void> {
    if (managerId === employeeId) throw apiError.invalidField('managerId', 'notSelf');
    const manager = await lockEmployeeInScope(trx, ctx, managerId, 'employees.view', meta);
    if (!manager || manager.status === 'archived') throw apiError.invalidField('managerId', 'exists');
    if (!manager.membership_id) throw apiError.conflict('manager_without_account', 'Un responsable doit avoir un compte pour contrôler les heures.');
    const { rows } = await sql<{ cycle: boolean; allowed: boolean }>`
      with recursive chain as (
        select ${managerId}::uuid as id
        union select l.manager_employee_id from org.reporting_line l join chain c on l.employee_id = c.id where l.valid_during @> current_date)
      select exists (select 1 from chain where id = ${employeeId}) as cycle,
             iam.can(${ctx.membershipId}, 'attendance.approve', ${employeeId}) as allowed`.execute(trx);
    if (rows[0].cycle) throw apiError.conflict('manager_cycle', 'Cette personne dépend déjà de ce collaborateur.');
    // On ne se donne pas à soi-même un droit que l'on n'a pas.
    if (manager.membership_id === ctx.membershipId && !rows[0].allowed) throw apiError.permissionDenied();
  }

  /** Sérialise les changements de hiérarchie et les archivages ; renvoie la date du jour de l'entreprise. */
  private async lockCompany(trx: Trx, ctx: RequestContext): Promise<string> {
    const { rows } = await sql<{ today: string }>`
      select (now() at time zone default_timezone)::date::text as today
      from platform.company where id = ${ctx.companyId} for no key update`.execute(trx);
    return rows[0].today;
  }

  /** Met fin à une appartenance. Révoquer le rôle du dernier propriétaire est refusé par la base (JB011). */
  private async endMembership(trx: Trx, ctx: RequestContext, membershipId: string): Promise<void> {
    const { rows } = await sql<{ denied: boolean }>`
      select iam.is_owner(${membershipId}) and not iam.is_owner(${ctx.membershipId}) as denied`.execute(trx);
    if (rows[0].denied) throw apiError.ownerProtected();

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
             (select json_build_object('id', m.id, 'firstName', m.first_name, 'lastName', m.last_name)
              from org.reporting_line l join hr.employee m on m.id = l.manager_employee_id
              where l.employee_id = e.id and l.valid_during @> current_date) as manager,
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
