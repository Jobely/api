import { Injectable } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { sql } from 'kysely';
import { writeAudit } from '../audit/audit';
import { apiError } from '../common/api-error';
import { mapPgError } from '../common/pg-error';
import { DbService, Trx } from '../database/db.service';
import type { RequestContext } from '../database/request-context';
import { UpdateEmployeeDto } from '../employees/dto/update-employee.dto';
import { EmployeesService } from '../employees/employees.service';
import { notify, settleForAll } from '../notifications/notify';
import type { CorrectableField, CreateDataRequestDto, ListDataRequestsDto } from './dto/data-request.dto';

const MAX_ITEMS = 100;

type RequestStatus = 'received' | 'in_progress' | 'fulfilled' | 'rejected' | 'withdrawn';
export type CorrectableFile = Record<CorrectableField, string | null>;

export interface DataRequest {
  id: string;
  /** `null` : demande libre. */
  field: CorrectableField | null;
  /** Valeur demandée ; `null` avec un champ : information à effacer. */
  value: string | null;
  message: string | null;
  status: RequestStatus;
  receivedAt: Date;
  dueAt: Date;
  closedAt: Date | null;
  answer: string | null;
  handledBy: string | null;
}
export interface DataRequestToHandle extends DataRequest {
  employee: { id: string; firstName: string; lastName: string; archived: boolean };
  /** Valeur actuelle dans la fiche. */
  current: string | null;
  own: boolean;
  /** Nul ne traite sa propre demande, sauf le propriétaire. */
  canDecide: boolean;
}

interface Meta { ip?: string; userAgent?: string }

const file = sql<CorrectableFile>`json_build_object('firstName', e.first_name, 'lastName', e.last_name, 'jobTitle', e.job_title, 'workEmail', e.work_email,
  'workPhone', e.work_phone, 'employeeNumber', e.employee_number, 'hiredOn', e.hired_on::text)`;
const columns = sql`r.id, r.field, r.value, r.message, r.status, r.received_at as "receivedAt", r.due_at as "dueAt", r.closed_at as "closedAt", r.answer,
  (select h.first_name || ' ' || h.last_name from hr.employee h where h.membership_id = r.handled_by_membership_id) as "handledBy"`;

/** Demandes de rectification. La base (platform.close_data_request) impose qui peut traiter ou retirer une demande. */
@Injectable()
export class DataRequestsService {
  constructor(private readonly db: DbService, private readonly employees: EmployeesService) {}

  // ------------------------------------------------------------------ pour soi
  mine(ctx: RequestContext): Promise<{ file: CorrectableFile; items: DataRequest[] }> {
    return this.db.withContext(ctx, (trx) => this.loadMine(trx, ctx));
  }

  create(ctx: RequestContext, dto: CreateDataRequestDto, meta: Meta): Promise<{ file: CorrectableFile; items: DataRequest[] }> {
    return this.db.withContext(ctx, async (trx) => {
      const me = await this.ownFile(trx, ctx);
      const value = dto.field ? checked(dto.field, dto.value) : null;
      if (dto.field ? me.file[dto.field] === value : dto.value) throw apiError.invalidField('value', dto.field ? 'unchanged' : 'needsField');
      if (!dto.field && !dto.message) throw apiError.invalidField('message', 'isNotEmpty');
      const { rows: [r] } = await sql<{ id: string }>`
        insert into platform.data_request (company_id, subject_user_id, employee_id, request_type, field, value, message)
        values (${ctx.companyId}, ${ctx.userId}, ${me.id}, 'rectification', ${dto.field ?? null}, ${value}, ${dto.message ?? null}) returning id`.execute(trx);
      await this.audit(trx, ctx, 'created', { employeeId: me.id, field: dto.field ?? null }, meta);
      await notify(trx, { to: { reviewersOf: me.id, permission: 'data_requests.manage' }, kind: 'team.data_requested', about: me.id, subjectId: r.id });
      return this.loadMine(trx, ctx);
    }).catch((e) => { throw mapPgError(e); });
  }

  withdraw(ctx: RequestContext, id: string, meta: Meta): Promise<{ file: CorrectableFile; items: DataRequest[] }> {
    return this.db.withContext(ctx, async (trx) => {
      const { rows: [r] } = await sql<{ employeeId: string; field: CorrectableField | null }>`
        select employee_id as "employeeId", field from platform.data_request where id = ${id} and subject_user_id = ${ctx.userId} for update`.execute(trx);
      if (!r) throw apiError.resourceNotFound();
      await sql`update platform.data_request set status = 'withdrawn' where id = ${id}`.execute(trx);
      await this.audit(trx, ctx, 'withdrawn', r, meta);
      await settleForAll(trx, 'team.data_requested', id);
      return this.loadMine(trx, ctx);
    }).catch((e) => { throw mapPgError(e); });
  }

  // ------------------------------------------------------------------ à traiter
  list(ctx: RequestContext, { state }: ListDataRequestsDto): Promise<{ items: DataRequestToHandle[] }> {
    return this.db.withContext(ctx, async (trx) => ({
      items: (await this.toHandle(trx, ctx, state === 'open' ? sql`r.closed_at is null` : sql`r.closed_at is not null`,
        state === 'open' ? sql`r.received_at, r.id` : sql`r.closed_at desc, r.id`)),
    }));
  }

  count(ctx: RequestContext): Promise<{ open: number }> {
    return this.db.withContext(ctx, async (trx) => {
      const { rows } = await sql<{ open: number }>`
        select count(*)::integer as open from platform.data_request r
        where r.closed_at is null and iam.can(${ctx.membershipId}, 'data_requests.manage', r.employee_id)
          and (r.subject_user_id <> ${ctx.userId} or iam.is_owner(${ctx.membershipId}))`.execute(trx);
      return rows[0];
    });
  }

  /** Une demande sur un champ corrige la fiche dans la même opération ; une demande libre est notée comme traitée. */
  accept(ctx: RequestContext, id: string, answer: string | undefined, meta: Meta): Promise<DataRequestToHandle> {
    return this.decide(ctx, id, 'fulfilled', answer ?? null, meta, async (trx, r) => {
      if (r.field) await this.employees.correct(trx, ctx, r.employee.id, plainToInstance(UpdateEmployeeDto, { [r.field]: r.value }), meta);
    });
  }

  refuse(ctx: RequestContext, id: string, answer: string, meta: Meta): Promise<DataRequestToHandle> {
    return this.decide(ctx, id, 'rejected', answer, meta);
  }

  // ------------------------------------------------------------------ interne
  private decide(
    ctx: RequestContext, id: string, status: RequestStatus, answer: string | null, meta: Meta, apply?: (trx: Trx, r: DataRequestToHandle) => Promise<void>,
  ): Promise<DataRequestToHandle> {
    return this.db.withContext(ctx, async (trx) => {
      await sql`select 1 from platform.data_request where id = ${id} for update`.execute(trx);
      const [r] = await this.toHandle(trx, ctx, sql`r.id = ${id}`);
      if (!r) throw apiError.resourceNotFound();
      await sql`update platform.data_request set status = ${status}, answer = ${answer} where id = ${id}`.execute(trx);
      await apply?.(trx, r);
      await this.audit(trx, ctx, status === 'fulfilled' ? 'accepted' : 'refused', { employeeId: r.employee.id, field: r.field }, meta);
      await settleForAll(trx, 'team.data_requested', id);
      await notify(trx, { to: { employee: r.employee.id }, kind: 'team.data_answered', subjectId: id });
      return (await this.toHandle(trx, ctx, sql`r.id = ${id}`))[0];
    }).catch((e) => { throw mapPgError(e); });
  }

  private async toHandle(trx: Trx, ctx: RequestContext, filter: ReturnType<typeof sql>, order = sql`r.id`): Promise<DataRequestToHandle[]> {
    const { rows } = await sql<DataRequestToHandle>`
      select ${columns}, ${file}->>r.field as current, r.subject_user_id = ${ctx.userId} as own,
             r.closed_at is null and (r.subject_user_id <> ${ctx.userId} or iam.is_owner(${ctx.membershipId})) as "canDecide",
             json_build_object('id', e.id, 'firstName', e.first_name, 'lastName', e.last_name, 'archived', e.status = 'archived') as employee
      from platform.data_request r join hr.employee e on e.id = r.employee_id
      where ${filter} and iam.can(${ctx.membershipId}, 'data_requests.manage', r.employee_id)
      order by ${order} limit ${MAX_ITEMS}`.execute(trx);
    return rows;
  }

  private async loadMine(trx: Trx, ctx: RequestContext) {
    const me = await this.ownFile(trx, ctx);
    const { rows } = await sql<DataRequest>`
      select ${columns} from platform.data_request r
      where r.subject_user_id = ${ctx.userId} and r.company_id = ${ctx.companyId}
      order by r.closed_at is not null, r.received_at desc, r.id limit ${MAX_ITEMS}`.execute(trx);
    return { file: me.file, items: rows };
  }

  private async ownFile(trx: Trx, ctx: RequestContext): Promise<{ id: string; file: CorrectableFile }> {
    const { rows } = await sql<{ id: string; file: CorrectableFile }>`select e.id, ${file} as file from hr.employee e where e.membership_id = ${ctx.membershipId}`.execute(trx);
    if (!rows[0]) throw apiError.employeeNotFound();
    return rows[0];
  }

  /** Nom du champ seulement, jamais sa valeur. */
  private audit(trx: Trx, ctx: RequestContext, action: string, r: { employeeId: string; field: CorrectableField | null }, meta: Meta) {
    return writeAudit(trx, ctx, { action: `data_request.${action}`, resourceType: 'employee', resourceId: r.employeeId, ...meta, details: { field: r.field ?? 'other' } });
  }
}

/** Mêmes règles que la modification d'une fiche : ce qui est demandé pourra être accepté. */
function checked(field: CorrectableField, value: string | null | undefined): string | null {
  const dto = plainToInstance(UpdateEmployeeDto, { [field]: value?.trim() || null });
  const [error] = validateSync(dto);
  if (error) throw apiError.invalidField('value', Object.keys(error.constraints ?? {})[0] ?? 'invalid');
  return dto[field] ?? null;
}
