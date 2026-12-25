import { Injectable } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { sql } from 'kysely';
import { writeAudit } from '../audit/audit';
import type { PermissionCode } from '../auth/permission.guard';
import { apiError } from '../common/api-error';
import { mapPgError } from '../common/pg-error';
import { DbService, Trx } from '../database/db.service';
import type { RequestContext } from '../database/request-context';
import { lockEmployeeInScope } from '../employees/employee-scope';
import type { CancelTimeEntryDto, CorrectTimeEntryDto, DeclareTimeEntryDto, ListTimeEntriesDto } from './dto/time-entry.dto';

/** Règles validées avec l'entreprise : 31 jours en arrière, 16 heures d'amplitude (aussi imposées par la base). */
const MAX_DAYS_BACK = 31;
const MAX_SPAN_MINUTES = 16 * 60;
const MAX_LIST_DAYS = 62;

type TimeEntryStatus = 'submitted' | 'confirmed' | 'disputed' | 'correction_requested' | 'corrected' | 'closed';

export interface Hours {
  date: string; // AAAA-MM-JJ, jour de début
  start: string; // HH:MM, heure locale
  end: string;
  endsNextDay: boolean;
  breakMinutes: number;
  durationMinutes: number; // calculée par le serveur ; 0 si annulée
  cancelled: boolean;
  activity: string | null;
  comment: string | null;
}
export interface TimeEntry extends Hours {
  id: string;
  version: number;
  status: TimeEntryStatus;
  timezone: string;
  /** Saisie par une autre personne que le collaborateur, avec son nom et son motif. */
  onBehalf: boolean;
  submittedBy: string | null;
  reason: string | null;
  submittedAt: Date;
  editable: boolean;
}
export interface TimeEntryEvent {
  type: string;
  at: Date;
  by: string | null;
  comment: string | null;
  onBehalf: boolean;
  /** Heures de la version concernée. */
  hours: Hours | null;
}
export interface TimeEntryDetail extends TimeEntry {
  employee: { id: string; firstName: string; lastName: string };
  history: TimeEntryEvent[]; // du plus ancien au plus récent
}

interface Meta { ip?: string; userAgent?: string }
interface HoursInput { date: string; start: string; end: string; breakMinutes: number }
interface LockedEntry {
  id: string; employee_id: string; membership_id: string | null; status: TimeEntryStatus; version: number;
  work_date: string; timezone: string; submit: boolean; review: boolean;
}

const hoursColumns = sql`
  to_char(v.started_at at time zone v.timezone, 'YYYY-MM-DD') as date,
  to_char(v.started_at at time zone v.timezone, 'HH24:MI') as start,
  to_char(v.ended_at at time zone v.timezone, 'HH24:MI') as "end",
  (v.ended_at at time zone v.timezone)::date > (v.started_at at time zone v.timezone)::date as "endsNextDay",
  v.break_minutes as "breakMinutes", v.worked_minutes as "durationMinutes", v.is_cancellation as cancelled, v.activity, v.comment`;

const personName = (membership: ReturnType<typeof sql.ref>) =>
  sql`(select p.first_name || ' ' || p.last_name from hr.employee p where p.membership_id = ${membership})`;

@Injectable()
export class TimeEntriesService {
  constructor(private readonly db: DbService) {}

  /** Déclarations d'un collaborateur sur un intervalle, avec le total déclaré. */
  async list(ctx: RequestContext, q: ListTimeEntriesDto, meta: Meta) {
    const days = (Date.parse(q.to) - Date.parse(q.from)) / 86_400_000;
    if (days < 0) throw apiError.invalidField('to', 'notBeforeFrom');
    if (days >= MAX_LIST_DAYS) throw apiError.invalidField('to', 'maxRange');

    const result = await this.db.withContext(ctx, async (trx) => {
      const employeeId = q.employeeId ?? await this.ownEmployeeId(trx, ctx);
      if (!employeeId || !await this.canView(trx, ctx, employeeId, meta)) return null;
      const items = await this.entries(trx, ctx, sql`e.employee_id = ${employeeId} and e.work_date between ${q.from}::date and ${q.to}::date`);
      return { employeeId, from: q.from, to: q.to, declaredMinutes: items.reduce((sum, e) => sum + e.durationMinutes, 0), items };
    });
    if (!result) throw apiError.employeeNotFound();
    return result;
  }

  /** Une déclaration et tout son historique : chaque version, chaque échange. */
  async get(ctx: RequestContext, id: string, meta: Meta): Promise<TimeEntryDetail> {
    const entry = await this.db.withContext(ctx, async (trx) => {
      const { rows } = await sql<{ employee_id: string }>`select employee_id from worktime.time_entry where id = ${id}`.execute(trx);
      if (!rows[0] || !await this.canView(trx, ctx, rows[0].employee_id, meta)) return null;
      return this.detail(trx, ctx, id);
    });
    if (!entry) throw apiError.timeEntryNotFound();
    return entry;
  }

  async declare(ctx: RequestContext, dto: DeclareTimeEntryDto, meta: Meta): Promise<TimeEntryDetail> {
    const entry = await this.db.withContext(ctx, async (trx) => {
      const own = await this.ownEmployeeId(trx, ctx);
      const employeeId = dto.employeeId ?? own;
      if (!employeeId) return null;
      const onBehalf = employeeId !== own;
      const employee = await lockEmployeeInScope(trx, ctx, employeeId, onBehalf ? 'attendance.review' : 'attendance.submit', meta);
      if (!employee) return onBehalf ? null : 'denied';
      if (employee.status === 'archived') throw apiError.employeeArchived();
      if (onBehalf && !dto.reason) throw apiError.invalidField('reason', 'requiredOnBehalf');

      const { rows } = await sql<{ timezone: string }>`
        select app.safe_timezone(coalesce(s.timezone, c.default_timezone)) as timezone
        from hr.employee e join platform.company c on c.id = e.company_id
        left join platform.establishment s on s.id = e.establishment_id and s.company_id = e.company_id
        where e.id = ${employeeId}`.execute(trx);
      const { timezone } = rows[0];
      const bounds = await this.checkedBounds(trx, dto, timezone);
      const id = randomUUID();
      await sql`insert into worktime.time_entry (company_id, id, employee_id, work_date, started_at, ended_at)
        values (${ctx.companyId}, ${id}, ${employeeId}, ${dto.date}::date, ${bounds.startedAt}, ${bounds.endedAt})`.execute(trx);
      await this.addVersion(trx, ctx, { id, version: 1, timezone, onBehalf, ...bounds, ...dto });
      if (onBehalf) await this.auditOnBehalf(trx, ctx, 'time_entry.declare', id, employeeId, meta);
      return this.detail(trx, ctx, id);
    }).catch((e) => { throw mapPgError(e); });
    if (entry === 'denied') throw apiError.permissionDenied();
    if (!entry) throw apiError.employeeNotFound();
    return entry;
  }

  /** Nouvelle version : la précédente reste dans l'historique. Refusée une fois les heures confirmées. */
  correct(ctx: RequestContext, id: string, dto: CorrectTimeEntryDto, meta: Meta): Promise<TimeEntryDetail> {
    return this.addToEntry(ctx, id, dto.version, 'time_entry.correct', meta, async (trx, entry, onBehalf) => {
      if (!dto.reason && onBehalf) throw apiError.invalidField('reason', 'requiredOnBehalf');
      if (!dto.reason && ['disputed', 'correction_requested'].includes(entry.status)) throw apiError.invalidField('reason', 'required');
      // Le jour d'origine reste permis au-delà de 31 jours : une correction peut être demandée tard.
      const bounds = await this.checkedBounds(trx, dto, entry.timezone, entry.work_date);
      await this.addVersion(trx, ctx, { id, timezone: entry.timezone, onBehalf, ...bounds, ...dto, version: entry.version + 1 });
    });
  }

  /** Déclaration faite par erreur : ramenée à 0 h, jamais supprimée. */
  cancel(ctx: RequestContext, id: string, dto: CancelTimeEntryDto, meta: Meta): Promise<TimeEntryDetail> {
    return this.addToEntry(ctx, id, dto.version, 'time_entry.cancel', meta, async (trx, entry, onBehalf) => {
      await sql`insert into worktime.time_entry_version (company_id, time_entry_id, version_no, started_at, ended_at, timezone, break_minutes,
          worked_minutes, activity, comment, is_cancellation, submitted_by_membership_id, submitted_on_behalf, change_reason)
        select company_id, time_entry_id, version_no + 1, started_at, ended_at, timezone, break_minutes, 0, activity, comment, true,
               ${ctx.membershipId}, ${onBehalf}, ${dto.reason}
        from worktime.time_entry_version where time_entry_id = ${id} and version_no = ${entry.version} and not is_cancellation`.execute(trx)
        .then((r) => { if (r.numAffectedRows !== 1n) throw apiError.timeEntryNotEditable(); });
    });
  }

  private async addToEntry(
    ctx: RequestContext, id: string, version: number, action: string, meta: Meta,
    write: (trx: Trx, entry: LockedEntry, onBehalf: boolean) => Promise<void>,
  ): Promise<TimeEntryDetail> {
    const result = await this.db.withContext(ctx, async (trx) => {
      const { rows } = await sql<LockedEntry>`
        select te.id, te.employee_id, e.membership_id, te.status, te.current_version_no as version,
               to_char(te.work_date, 'YYYY-MM-DD') as work_date,
               (select v.timezone from worktime.time_entry_version v where v.time_entry_id = te.id and v.version_no = te.current_version_no) as timezone,
               iam.can(${ctx.membershipId}, 'attendance.submit', te.employee_id) as submit,
               iam.can(${ctx.membershipId}, 'attendance.review', te.employee_id) as review
        from worktime.time_entry te join hr.employee e on e.id = te.employee_id
        where te.id = ${id} for update of te`.execute(trx);
      const entry = rows[0];
      if (!entry) return null;
      const onBehalf = entry.membership_id !== ctx.membershipId;
      if (!(onBehalf ? entry.review : entry.submit)) {
        const permission = onBehalf ? 'attendance.review' : 'attendance.submit';
        await this.auditDenied(trx, ctx, permission, 'time_entry', id, meta);
        return onBehalf ? null : 'denied';
      }
      if (entry.version !== version) throw apiError.timeEntryChanged();
      await write(trx, entry, onBehalf);
      if (onBehalf) await this.auditOnBehalf(trx, ctx, action, id, entry.employee_id, meta);
      return this.detail(trx, ctx, id);
    }).catch((e) => { throw mapPgError(e); });
    if (result === 'denied') throw apiError.permissionDenied();
    if (!result) throw apiError.timeEntryNotFound();
    return result;
  }

  /** Instants et durée calculés par la base ; règles de saisie. `keptDate` : jour déjà déclaré, toujours permis. */
  private async checkedBounds(trx: Trx, h: HoursInput, timezone: string, keptDate?: string) {
    const { rows } = await sql<{ startedAt: Date; endedAt: Date; span: number; future: boolean; daysBack: number }>`
      select b.o_started_at as "startedAt", b.o_ended_at as "endedAt",
             (extract(epoch from b.o_ended_at - b.o_started_at) / 60)::integer as span,
             b.o_ended_at > now() as future, (now() at time zone ${timezone})::date - ${h.date}::date as "daysBack"
      from worktime.shift_bounds(${h.date}::date, ${h.start}::time, ${h.end}::time, ${timezone}) b`.execute(trx);
    const { startedAt, endedAt, span, future, daysBack } = rows[0];
    if (daysBack < 0) throw apiError.invalidField('date', 'notInFuture');
    if (daysBack > MAX_DAYS_BACK && h.date !== keptDate) throw apiError.invalidField('date', 'tooOld');
    if (span <= 0 || span > MAX_SPAN_MINUTES) throw apiError.invalidField('end', 'maxSpan');
    if (future) throw apiError.invalidField('end', 'notInFuture');
    if (h.breakMinutes >= span) throw apiError.invalidField('breakMinutes', 'shorterThanSpan');
    return { startedAt, endedAt, workedMinutes: span - h.breakMinutes };
  }

  /** La base en déduit la durée, l'état et le journal de la déclaration (worktime.apply_time_entry_version). */
  private async addVersion(trx: Trx, ctx: RequestContext, v: {
    id: string; version: number; timezone: string; onBehalf: boolean; startedAt: Date; endedAt: Date; workedMinutes: number;
    breakMinutes: number; activity?: string; comment?: string; reason?: string;
  }): Promise<void> {
    await sql`insert into worktime.time_entry_version (company_id, time_entry_id, version_no, started_at, ended_at, timezone, break_minutes,
        worked_minutes, activity, comment, submitted_by_membership_id, submitted_on_behalf, change_reason)
      values (${ctx.companyId}, ${v.id}, ${v.version}, ${v.startedAt}, ${v.endedAt}, ${v.timezone}, ${v.breakMinutes},
        ${v.workedMinutes}, ${v.activity ?? null}, ${v.comment ?? null}, ${ctx.membershipId}, ${v.onBehalf}, ${v.reason ?? null})`.execute(trx);
  }

  private async entries(trx: Trx, ctx: RequestContext, where: ReturnType<typeof sql>): Promise<(TimeEntry & { employeeId: string })[]> {
    const { rows } = await sql<TimeEntry & { employeeId: string }>`
      select e.id, e.employee_id as "employeeId", e.current_version_no as version, e.status, v.timezone, ${hoursColumns},
             v.submitted_on_behalf as "onBehalf", ${personName(sql.ref('v.submitted_by_membership_id'))} as "submittedBy",
             v.change_reason as reason, v.submitted_at as "submittedAt",
             e.status not in ('confirmed','closed')
               and not exists (select 1 from worktime.time_period p where p.status = 'closed' and p.period @> e.work_date)
               and iam.can(${ctx.membershipId}, case when m.membership_id = ${ctx.membershipId} then 'attendance.submit' else 'attendance.review' end, e.employee_id)
               as editable
      from worktime.time_entry e
      join worktime.time_entry_version v on v.time_entry_id = e.id and v.version_no = e.current_version_no
      join hr.employee m on m.id = e.employee_id
      where ${where} order by e.started_at, e.created_at`.execute(trx);
    return rows;
  }

  private async detail(trx: Trx, ctx: RequestContext, id: string): Promise<TimeEntryDetail> {
    const [{ employeeId, ...entry }] = await this.entries(trx, ctx, sql`e.id = ${id}`);
    const employee = await sql<TimeEntryDetail['employee']>`
      select id, first_name as "firstName", last_name as "lastName" from hr.employee where id = ${employeeId}`.execute(trx);
    const events = await sql<Omit<TimeEntryEvent, 'hours'> & Hours>`
      select ev.event_type as type, ev.created_at as at, ${personName(sql.ref('ev.actor_membership_id'))} as by, ev.comment as "eventComment",
             v.submitted_on_behalf as "onBehalf", ${hoursColumns}
      from worktime.time_entry_event ev
      join worktime.time_entry_version v on v.time_entry_id = ev.time_entry_id and v.version_no = ev.version_no
      where ev.time_entry_id = ${id} order by ev.created_at, ev.version_no`.execute(trx);
    const history = (events.rows as unknown as (Hours & { type: string; at: Date; by: string | null; eventComment: string | null; onBehalf: boolean })[])
      .map(({ type, at, by, eventComment, onBehalf, ...hours }) => ({ type, at, by, comment: eventComment, onBehalf, hours }));
    return { ...entry, employee: employee.rows[0], history };
  }

  private async ownEmployeeId(trx: Trx, ctx: RequestContext): Promise<string | null> {
    const row = await trx.selectFrom('hr.employee').select('id').where('membership_id', '=', ctx.membershipId).executeTakeFirst();
    return row?.id ?? null;
  }

  private async canView(trx: Trx, ctx: RequestContext, employeeId: string, meta: Meta): Promise<boolean> {
    const { rows } = await sql<{ allowed: boolean }>`
      select iam.can(${ctx.membershipId}, 'attendance.view', e.id) as allowed from hr.employee e where e.id = ${employeeId}`.execute(trx);
    if (rows[0] && !rows[0].allowed) await this.auditDenied(trx, ctx, 'attendance.view', 'employee', employeeId, meta);
    return rows[0]?.allowed ?? false;
  }

  private auditDenied(trx: Trx, ctx: RequestContext, permission: PermissionCode, resourceType: string, resourceId: string, meta: Meta) {
    return writeAudit(trx, ctx, { action: 'access.denied', outcome: 'denied', resourceType, resourceId, ...meta, details: { permission, reason: 'out_of_scope' } });
  }

  private auditOnBehalf(trx: Trx, ctx: RequestContext, action: string, id: string, employeeId: string, meta: Meta) {
    return writeAudit(trx, ctx, { action, resourceType: 'time_entry', resourceId: id, ...meta, details: { onBehalf: true, employeeId } });
  }
}
