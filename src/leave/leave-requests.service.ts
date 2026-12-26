import { Injectable } from '@nestjs/common';
import { RawBuilder, sql } from 'kysely';
import { writeAudit } from '../audit/audit';
import type { PermissionCode } from '../auth/permission.guard';
import { apiError } from '../common/api-error';
import { shownName } from '../common/lang';
import { mapPgError } from '../common/pg-error';
import { DbService, Trx } from '../database/db.service';
import type { RequestContext } from '../database/request-context';
import { lockEmployeeInScope } from '../employees/employee-scope';
import { NotificationKind, notify, readOwn, settleForAll } from '../notifications/notify';
import type { AbsencesDto, PreviewLeaveDto, SubmitLeaveDto } from './dto/leave-request.dto';

const MAX_REQUEST_DAYS = 731;
const MAX_RANGE_DAYS = 92;
const MAX_ITEMS = 100;
const MAX_COLLEAGUES = 5;

export interface LeaveTypeChoice { id: string; name: string; needsApproval: boolean; requiresBalance: boolean; isPaid: boolean }

/** `blocking` : l'envoi serait refusé. Sinon Jobely avertit, l'entreprise décide. */
export interface LeaveIssue { code: 'no_counted_day' | 'too_old' | 'overlap' | 'balance_insufficient' | 'hours_declared' | 'month_closed'; blocking: boolean }

export interface LeavePreview {
  days: number;
  /** Enregistrée sans attendre : simple déclaration, ou saisie par qui peut l'accorder. */
  immediate: boolean;
  /** `null` : ce type n'a pas de solde, ou l'utilisateur n'a pas à le connaître. */
  balance: { current: number; pending: number; after: number } | null;
  issues: LeaveIssue[];
}

interface Person { id: string; firstName: string; lastName: string }

export interface LeaveItem {
  id: string;
  employee: Person;
  /** `null` : type confidentiel, visible de l'intéressé, des RH et du propriétaire. */
  typeName: string | null;
  start: string;
  startHalf: boolean;
  end: string;
  endHalf: boolean;
  days: number;
  status: 'pending' | 'approved' | 'rejected' | 'canceled' | 'withdrawn';
  declared: boolean;
  comment: string | null;
  own: boolean;
  canDecide: boolean;
  /** Retirer une demande en attente (sans motif). */
  canWithdraw: boolean;
  /** Annuler une absence accordée ou déclarée (motif obligatoire). */
  canCancel: boolean;
}

/** Ce qu'il faut savoir avant de décider. Rien de tout cela n'empêche d'accorder, sauf un solde que l'entreprise a choisi de bloquer. */
export interface LeaveAdvice {
  balanceInsufficient: boolean;
  hoursDeclared: boolean;
  /** Les heures d'un des mois touchés sont déjà clôturées. */
  monthClosed: boolean;
  absentCount: number;
  absent: { firstName: string; lastName: string; start: string; end: string; pending: boolean }[];
}

export interface LeaveDetail extends LeaveItem {
  advice: LeaveAdvice | null; // seulement pour qui doit décider
  history: { type: string; at: Date; by: string | null; comment: string | null }[];
}

interface Meta { ip?: string; userAgent?: string }

const span = (start: string, end: string) => (Date.parse(end) - Date.parse(start)) / 86_400_000;

@Injectable()
export class LeaveRequestsService {
  constructor(private readonly db: DbService) {}

  async types(ctx: RequestContext): Promise<{ items: LeaveTypeChoice[] }> {
    const { rows } = await this.db.withContext(ctx, (trx) => sql<LeaveTypeChoice>`
      select t.id, ${shownName('leave', 't')} as name, t.needs_approval as "needsApproval", t.requires_balance as "requiresBalance", t.is_paid as "isPaid"
      from absence.leave_type t where t.is_active order by t.sort_order, 2`.execute(trx));
    return { items: rows };
  }

  /** Même calcul que l'envoi, sans rien écrire. */
  preview(ctx: RequestContext, dto: PreviewLeaveDto, meta: Meta): Promise<LeavePreview> {
    return this.forEmployee(ctx, dto, meta, async (trx, employeeId, own) => {
      const { rows } = await sql<{
        days: number; needsApproval: boolean; requiresBalance: boolean; blocks: boolean; current: number; available: number;
        tooOld: boolean; overlap: boolean; hours: boolean; closed: boolean; seesBalance: boolean; owner: boolean;
      }>`
        select absence.count_days(t.company_id, ${dto.start}::date, ${dto.end}::date, ${dto.startHalf}, ${dto.endHalf})::float8 as days,
               t.needs_approval as "needsApproval", t.requires_balance as "requiresBalance", t.overdraw = 'block' as blocks,
               coalesce((select b.balance from absence.leave_balance b where b.employee_id = ${employeeId} and b.leave_type_id = t.id), 0)::float8 as current,
               absence.available_days(${employeeId}, t.id)::float8 as available,
               absence.is_too_old(${ctx.membershipId}, ${employeeId}, t.id, ${dto.start}::date) as "tooOld",
               exists (select 1 from absence.leave_request r where r.employee_id = ${employeeId} and r.status in ('pending','approved')
                 and tsrange(r.starts_on + case when r.starts_half_day then interval '12 hours' else interval '0' end,
                             r.ends_on + case when r.ends_half_day then interval '12 hours' else interval '24 hours' end)
                  && tsrange(${dto.start}::date + case when ${dto.startHalf} then interval '12 hours' else interval '0' end,
                             ${dto.end}::date + case when ${dto.endHalf} then interval '12 hours' else interval '24 hours' end)) as overlap,
               exists (select 1 from worktime.time_entry w where w.employee_id = ${employeeId} and not w.is_cancelled
                 and w.work_date between ${dto.start}::date and ${dto.end}::date) as hours,
               ${this.monthClosed(sql`${dto.start}::date`, sql`${dto.end}::date`)} as closed,
               ${own} or iam.can(${ctx.membershipId}, 'leave.adjust_balance', ${employeeId}) as "seesBalance",
               iam.is_owner(${ctx.membershipId}) as owner
        from absence.leave_type t where t.id = ${dto.typeId} and t.is_active`.execute(trx);
      const p = rows[0];
      if (!p) throw apiError.invalidField('typeId', 'exists');
      const issues: LeaveIssue[] = [];
      if (p.days === 0) issues.push({ code: 'no_counted_day', blocking: true });
      if (p.tooOld) issues.push({ code: 'too_old', blocking: true });
      if (p.overlap) issues.push({ code: 'overlap', blocking: true });
      if (p.requiresBalance && p.available < p.days) issues.push({ code: 'balance_insufficient', blocking: p.blocks });
      if (p.hours) issues.push({ code: 'hours_declared', blocking: false });
      if (p.closed) issues.push({ code: 'month_closed', blocking: false });
      return {
        days: p.days, immediate: !p.needsApproval || !own || p.owner, issues,
        balance: p.requiresBalance && p.seesBalance
          ? { current: p.current, pending: p.current - p.available, after: p.available - p.days } : null,
      };
    });
  }

  submit(ctx: RequestContext, dto: SubmitLeaveDto, meta: Meta): Promise<LeaveDetail> {
    return this.forEmployee(ctx, dto, meta, async (trx, employeeId, own) => {
      if (!own && !dto.comment) throw apiError.invalidField('comment', 'requiredOnBehalf');
      const { rows } = await sql<{ id: string }>`
        select absence.submit_leave(${employeeId}, ${dto.typeId}, ${dto.start}::date, ${dto.end}::date, ${dto.startHalf}, ${dto.endHalf},
                                    ${dto.comment ?? null}) as id`.execute(trx);
      const detail = await this.detail(trx, ctx, rows[0].id);
      // Saisie pour un autre, ou absence que le propriétaire s'accorde : la trace est obligatoire.
      if (!own || (detail.status === 'approved' && !detail.declared)) await this.trace(trx, ctx, 'leave.record', detail, meta);
      if (!own) await this.notifyLeave(trx, detail, 'leave.entered_for_you');
      else if (detail.status === 'pending') await this.notifyLeave(trx, detail, 'leave.requested');
      else if (detail.declared) await this.notifyLeave(trx, detail, 'leave.declared');
      return detail;
    });
  }

  /** Demandes d'un collaborateur, de la plus lointaine dans l'avenir à la plus ancienne. */
  async list(ctx: RequestContext, employeeId: string | undefined, meta: Meta): Promise<{ items: LeaveItem[] }> {
    const items = await this.db.withContext(ctx, async (trx) => {
      const own = await this.ownEmployeeId(trx, ctx);
      const id = employeeId ?? own;
      if (!id || (id !== own && !await lockEmployeeInScope(trx, ctx, id, 'leave.review', meta))) return null;
      return this.items(trx, ctx, sql`r.employee_id = ${id}`, sql`r.starts_on desc, r.created_at desc`);
    });
    if (!items) throw apiError.employeeNotFound();
    return { items };
  }

  /** Demandes que l'utilisateur peut accorder ou refuser, les plus proches d'abord, avec de quoi décider. */
  async review(ctx: RequestContext): Promise<{ total: number; items: (LeaveItem & { advice: LeaveAdvice })[] }> {
    return this.db.withContext(ctx, async (trx) => {
      const items = await this.items(trx, ctx, this.toDecide(ctx), sql`r.starts_on, r.created_at`);
      const advice = await this.advice(trx, ctx, items.map((i) => i.id));
      return { total: await this.countToDecide(trx, ctx), items: items.map((i) => ({ ...i, advice: advice.get(i.id)! })) };
    });
  }

  async todo(ctx: RequestContext): Promise<{ toReview: number }> {
    return this.db.withContext(ctx, async (trx) => ({ toReview: await this.countToDecide(trx, ctx) }));
  }

  /** Absences accordées des collaborateurs que l'utilisateur encadre. */
  async absences(ctx: RequestContext, q: AbsencesDto): Promise<{ items: LeaveItem[] }> {
    if (span(q.from, q.to) < 0) throw apiError.invalidField('to', 'notBeforeFrom');
    if (span(q.from, q.to) >= MAX_RANGE_DAYS) throw apiError.invalidField('to', 'maxRange');
    const items = await this.db.withContext(ctx, (trx) => this.items(trx, ctx,
      sql`r.status = 'approved' and r.starts_on <= ${q.to}::date and r.ends_on >= ${q.from}::date and r.employee_id in ${this.scope(ctx)}`,
      sql`r.starts_on, r.created_at`));
    return { items };
  }

  get(ctx: RequestContext, id: string, meta: Meta): Promise<LeaveDetail> {
    return this.onRequest(ctx, id, meta, async () => undefined);
  }

  decide(ctx: RequestContext, id: string, approve: boolean, comment: string | undefined, meta: Meta): Promise<LeaveDetail> {
    return this.onRequest(ctx, id, meta, async (trx, own) => {
      await sql`select absence.decide_leave(${id}, ${approve}, ${comment ?? null})`.execute(trx);
      await settleForAll(trx, 'leave.requested', id);
      await readOwn(trx, ['reminder.leave_to_review'], { group: 'leave' });
      await this.notifyLeave(trx, await this.detail(trx, ctx, id), approve ? 'leave.approved' : 'leave.rejected');
      return own ? 'leave.self_decide' : undefined;
    }, 'leave.review');
  }

  cancel(ctx: RequestContext, id: string, reason: string | undefined, meta: Meta): Promise<LeaveDetail> {
    return this.onRequest(ctx, id, meta, async (trx, own) => {
      await sql`select absence.cancel_leave(${id}, ${reason ?? null})`.execute(trx);
      await settleForAll(trx, 'leave.requested', id);
      const detail = await this.detail(trx, ctx, id);
      // Absence que le propriétaire s'était accordée : personne n'avait été prévenu.
      if (!own || detail.status === 'withdrawn' || detail.declared) await this.notifyLeave(trx, detail, own ? 'leave.withdrawn' : 'leave.cancelled');
      return own ? undefined : 'leave.cancel';
    });
  }

  /** Contrôle des dates et de la portée, puis `action`. Refus tracé : la transaction est validée avant l'erreur. */
  private async forEmployee<T>(
    ctx: RequestContext, dto: PreviewLeaveDto, meta: Meta, action: (trx: Trx, employeeId: string, own: boolean) => Promise<T>,
  ): Promise<T> {
    const days = span(dto.start, dto.end);
    if (days < 0) throw apiError.invalidField('end', 'notBeforeStart');
    if (days >= MAX_REQUEST_DAYS || Date.parse(dto.start) > Date.now() + MAX_REQUEST_DAYS * 86_400_000) throw apiError.invalidField('end', 'maxRange');
    if (days === 0 && dto.startHalf && dto.endHalf) throw apiError.invalidField('endHalf', 'emptyDay');
    const result = await this.db.withContext(ctx, async (trx) => {
      const ownId = await this.ownEmployeeId(trx, ctx);
      const employeeId = dto.employeeId ?? ownId;
      if (!employeeId) return { refused: 'missing' as const };
      const own = employeeId === ownId;
      const employee = await lockEmployeeInScope(trx, ctx, employeeId, own ? 'leave.request' : 'leave.review', meta);
      if (!employee) return { refused: own ? 'denied' as const : 'missing' as const };
      if (employee.status === 'archived') throw apiError.employeeArchived();
      return { value: await action(trx, employeeId, own) };
    }).catch((e) => { throw mapPgError(e); });
    if ('value' in result) return result.value as T;
    throw result.refused === 'denied' ? apiError.permissionDenied() : apiError.employeeNotFound();
  }

  /**
   * La fiche est verrouillée avant la demande, comme dans un archivage : pas d'interblocage entre une décision et un départ.
   * `write` renvoie l'action à tracer dans l'audit, s'il y en a une.
   */
  private async onRequest(
    ctx: RequestContext, id: string, meta: Meta, write: (trx: Trx, own: boolean) => Promise<string | undefined>, needed?: PermissionCode,
  ): Promise<LeaveDetail> {
    const result = await this.db.withContext(ctx, async (trx) => {
      const { rows } = await sql<{ own: boolean; review: boolean }>`
        select e.membership_id is not distinct from ${ctx.membershipId}::uuid as own, iam.can(${ctx.membershipId}, 'leave.review', e.id) as review
        from absence.leave_request r join hr.employee e on e.id = r.employee_id where r.id = ${id} for key share of e`.execute(trx);
      if (!rows[0]) return null;
      const { own, review } = rows[0];
      if (!review && (needed || !own)) {
        await writeAudit(trx, ctx, {
          action: 'access.denied', outcome: 'denied', resourceType: 'leave_request', resourceId: id, ...meta,
          details: { permission: 'leave.review', reason: 'out_of_scope' },
        });
        return null;
      }
      const action = await write(trx, own);
      const detail = await this.detail(trx, ctx, id);
      if (action) await this.trace(trx, ctx, action, detail, meta);
      return detail;
    }).catch((e) => { throw mapPgError(e); });
    if (!result) throw apiError.resourceNotFound();
    return result;
  }

  /** Dates seulement : le type d'absence, parfois confidentiel, se lit dans la demande. */
  private notifyLeave(trx: Trx, r: LeaveItem, kind: NotificationKind) {
    const base = { kind, subjectId: r.id, data: { start: r.start, end: r.end } };
    return ['leave.requested', 'leave.declared', 'leave.withdrawn'].includes(kind)
      ? notify(trx, { ...base, to: { reviewersOf: r.employee.id, permission: 'leave.review' }, about: r.employee.id })
      : notify(trx, { ...base, to: { employee: r.employee.id } });
  }

  private trace(trx: Trx, ctx: RequestContext, action: string, r: LeaveItem, meta: Meta) {
    return writeAudit(trx, ctx, { action, resourceType: 'leave_request', resourceId: r.id, ...meta, details: { employeeId: r.employee.id, own: r.own } });
  }

  private monthClosed(start: RawBuilder<unknown>, end: RawBuilder<unknown>) {
    return sql`exists (select 1 from worktime.time_period c where c.status = 'closed' and c.period && daterange(${start}, ${end}, '[]'))`;
  }

  /** Collaborateurs en poste que l'utilisateur encadre. */
  private scope(ctx: RequestContext) {
    return sql`(select p.id from hr.employee p where p.status <> 'archived' and iam.can(${ctx.membershipId}, 'leave.review', p.id))`;
  }

  private toDecide(ctx: RequestContext) {
    return sql`r.status = 'pending' and r.employee_id in ${this.scope(ctx)}
      and (iam.is_owner(${ctx.membershipId}) or not exists (
        select 1 from hr.employee me where me.id = r.employee_id and me.membership_id = ${ctx.membershipId}))`;
  }

  private async countToDecide(trx: Trx, ctx: RequestContext): Promise<number> {
    const { rows } = await sql<{ n: number }>`select count(*)::integer as n from absence.leave_request r where ${this.toDecide(ctx)}`.execute(trx);
    return rows[0].n;
  }

  private async items(trx: Trx, ctx: RequestContext, where: ReturnType<typeof sql>, order: ReturnType<typeof sql>): Promise<LeaveItem[]> {
    const { rows } = await sql<LeaveItem>`
      select r.id, json_build_object('id', e.id, 'firstName', e.first_name, 'lastName', e.last_name) as employee,
             case when k.own or not t.is_confidential or iam.can(${ctx.membershipId}, 'leave.adjust_balance', e.id) then ${shownName('leave', 't')} end as "typeName",
             r.starts_on::text as start, r.starts_half_day as "startHalf", r.ends_on::text as "end", r.ends_half_day as "endHalf",
             r.quantity::float8 as days, r.status, r.declared, r.comment, k.own,
             r.status = 'pending' and k.review and (not k.own or k.owner) as "canDecide",
             r.status = 'pending' and k.own as "canWithdraw",
             r.status = 'approved' and case when k.own then k.owner or (r.declared and r.created_by_membership_id = ${ctx.membershipId})
                                            else k.review end as "canCancel"
      from absence.leave_request r
      join absence.leave_type t on t.id = r.leave_type_id
      join hr.employee e on e.id = r.employee_id
      cross join lateral (select e.membership_id is not distinct from ${ctx.membershipId}::uuid as own, iam.is_owner(${ctx.membershipId}) as owner,
                                 iam.can(${ctx.membershipId}, 'leave.review', e.id) as review) k
      where ${where} order by ${order} limit ${MAX_ITEMS}`.execute(trx);
    return rows;
  }

  private async detail(trx: Trx, ctx: RequestContext, id: string): Promise<LeaveDetail> {
    const [item] = await this.items(trx, ctx, sql`r.id = ${id}`, sql`r.id`);
    const history = await sql<LeaveDetail['history'][number]>`
      select ev.event_type as type, ev.created_at as at,
             case when ev.event_type = 'canceled' then app.shown_text('reason.departure', ev.comment) else ev.comment end as comment,
             (select p.first_name || ' ' || p.last_name from hr.employee p where p.membership_id = ev.actor_membership_id) as by
      from absence.leave_request_event ev where ev.leave_request_id = ${id} order by ev.created_at`.execute(trx);
    const advice = item.canDecide ? (await this.advice(trx, ctx, [id])).get(id)! : null;
    return { ...item, advice, history: history.rows };
  }

  /** Collègues déjà absents ou en demande sur ces dates, du même département d'abord, parmi ceux que l'utilisateur encadre. */
  private async advice(trx: Trx, ctx: RequestContext, ids: string[]): Promise<Map<string, LeaveAdvice>> {
    if (ids.length === 0) return new Map();
    const { rows } = await sql<LeaveAdvice & { id: string }>`
      with scope as materialized (select p.id, p.first_name, p.last_name, p.primary_department_id from hr.employee p where p.id in ${this.scope(ctx)})
      select r.id,
             t.requires_balance and coalesce((select b.balance from absence.leave_balance b
               where b.employee_id = r.employee_id and b.leave_type_id = r.leave_type_id), 0) < r.quantity as "balanceInsufficient",
             exists (select 1 from worktime.time_entry w where w.employee_id = r.employee_id and not w.is_cancelled
               and w.work_date between r.starts_on and r.ends_on) as "hoursDeclared",
             ${this.monthClosed(sql`r.starts_on`, sql`r.ends_on`)} as "monthClosed",
             coalesce(a.n, 0)::integer as "absentCount", coalesce(a.people, '[]'::json) as absent
      from absence.leave_request r
      join absence.leave_type t on t.id = r.leave_type_id
      join hr.employee e on e.id = r.employee_id
      left join lateral (
        select max(x.n) as n, json_agg(json_build_object('firstName', x.first_name, 'lastName', x.last_name, 'start', x.starts_on,
                 'end', x.ends_on, 'pending', x.pending) order by x.rank) as people
        from (select s.first_name, s.last_name, o.starts_on, o.ends_on, o.status = 'pending' as pending, count(*) over () as n,
                     row_number() over (order by (s.primary_department_id = e.primary_department_id) is true desc, o.starts_on, o.id) as rank
              from absence.leave_request o join scope s on s.id = o.employee_id
              where o.employee_id <> r.employee_id and o.status in ('pending','approved') and o.starts_on <= r.ends_on and o.ends_on >= r.starts_on
              order by rank limit ${MAX_COLLEAGUES}) x) a on true
      where r.id in (${sql.join(ids)})`.execute(trx);
    return new Map(rows.map(({ id, ...advice }) => [id, advice]));
  }

  private async ownEmployeeId(trx: Trx, ctx: RequestContext): Promise<string | null> {
    const row = await trx.selectFrom('hr.employee').select('id').where('membership_id', '=', ctx.membershipId).executeTakeFirst();
    return row?.id ?? null;
  }
}
