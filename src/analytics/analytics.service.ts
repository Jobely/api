import { Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import { writeAudit } from '../audit/audit';
import { apiError } from '../common/api-error';
import { Cell, toCsv } from '../common/csv';
import type { DownloadFile } from '../common/download';
import { Lang, shownName } from '../common/lang';
import { DbService, Trx } from '../database/db.service';
import type { RequestContext } from '../database/request-context';
import type { AnalyticsExportQuery, AnalyticsQuery } from './dto/analytics.dto';

const MAX_MONTHS = 12;

/** `null` partout : partie que le lecteur n'a pas le droit de voir, jamais un zéro. */
export interface Analytics {
  /** Faux : les chiffres ne couvrent qu'une partie de l'entreprise (chef d'équipe). */
  wholeCompany: boolean;
  /** `minutes` : heures validées (confirmées ou clôturées) ; `pendingMinutes` : déclarées, encore à confirmer ; `people` : personnes ayant des heures validées. */
  months: { month: string; minutes: number | null; pendingMinutes: number | null; people: number | null; days: number | null }[];
  /** Par ordre alphabétique : ni note ni classement. `…ByMonth` suit `months`. `isActive` : en poste à la fin de la période. */
  people: {
    id: string; firstName: string; lastName: string; isActive: boolean;
    minutes: number | null; pendingMinutes: number | null; minutesByMonth: number[] | null; days: number | null; daysByMonth: number[] | null;
  }[];
  /** Composition actuelle des groupes ; une personne membre de deux groupes compte dans chacun. Vide si un groupe est choisi. */
  groups: { id: string; name: string; people: number; minutes: number | null; days: number | null }[];
  /** Une déclaration à plusieurs activités compte en entier dans chacune. `id` nul : sans activité. */
  activities: { id: string | null; name: string | null; minutes: number; entries: number }[] | null;
  /** Heures validées du lundi au dimanche. */
  weekdays: number[] | null;
  /** `name` nul : type confidentiel. */
  absenceTypes: { name: string | null; isPaid: boolean; days: number }[] | null;
  filters: { groups: Named[]; activities: Named[] };
  /** `not_in_plan` : droit donné, mais la formule n'inclut pas les rapports. */
  export: 'available' | 'not_in_plan' | null;
}

interface Named { id: string; name: string }
interface Meta { ip?: string; userAgent?: string }
interface Person { id: string; firstName: string; lastName: string; number: string | null; hours: boolean; leave: boolean; exportable: boolean; isActive: boolean }
interface HoursRow { id: string; month: string; minutes: number; pending: number }
interface LeaveRow { id: string; month: string; name: string | null; isPaid: boolean; days: number }
interface Rights { hours: boolean; leave: boolean; wholeCompany: boolean; export: Analytics['export'] }
interface Loaded { rights: Rights; people: Person[]; groups: (Named & { members: string[] })[]; activities: Named[]; hours: HoursRow[]; leave: LeaveRow[] }

const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);
/** Lignes rangées par personne : une grande équipe se lit en une fois, sans tout reparcourir pour chacun. */
function byPerson<T extends { id: string }>(rows: T[]): (id: string) => T[] {
  const map = new Map<string, T[]>();
  for (const row of rows) map.set(row.id, [...(map.get(row.id) ?? []), row]);
  return (id) => map.get(id) ?? [];
}

/** Les mois demandés, dans l'ordre. */
function monthsOf({ from, to }: AnalyticsQuery): string[] {
  const index = (month: string) => Number(month.slice(0, 4)) * 12 + Number(month.slice(5)) - 1;
  const count = index(to) - index(from) + 1;
  if (count < 1) throw apiError.invalidField('to', 'notBeforeFrom');
  if (count > MAX_MONTHS) throw apiError.invalidField('to', 'maxRange');
  return Array.from({ length: count }, (_, i) => {
    const n = index(from) + i;
    return `${Math.floor(n / 12)}-${String((n % 12) + 1).padStart(2, '0')}`;
  });
}

/**
 * Sommes de ce que le lecteur peut déjà ouvrir une par une : le droit est vérifié personne par personne, séparément pour les heures et
 * pour les absences. Un chef d'équipe n'y trouve que ses groupes.
 */
@Injectable()
export class AnalyticsService {
  constructor(private readonly db: DbService) {}

  async get(ctx: RequestContext, q: AnalyticsQuery): Promise<Analytics> {
    const months = monthsOf(q);
    const result = await this.db.withContext(ctx, async (trx) => {
      const data = await this.load(trx, ctx, q, months);
      if (!data) return null;
      const seen = data.people.filter((p) => p.hours).map((p) => p.id);
      return {
        ...this.summary(data, q, months),
        activities: data.rights.hours ? await this.activities(trx, seen, q, months) : null,
        weekdays: data.rights.hours ? await this.weekdays(trx, seen, q, months) : null,
      };
    });
    if (!result) throw apiError.resourceNotFound();
    return result;
  }

  async export(ctx: RequestContext, q: AnalyticsExportQuery, meta: Meta): Promise<DownloadFile> {
    const months = monthsOf(q);
    const result = await this.db.withContext(ctx, async (trx) => {
      const data = await this.load(trx, ctx, q, months);
      if (!data) return null;
      // Exporter ne donne pas le droit de lire : sans l'un des deux droits de lecture, rien ne sort.
      if (!data.rights.hours && !data.rights.leave) {
        await writeAudit(trx, ctx, { action: 'access.denied', outcome: 'denied', ...meta, details: { permission: 'attendance.review | leave.review', reason: 'permission_denied' } });
        return 'denied' as const;
      }
      const rows = exportRows(data, months, q.lang);
      if (rows.length > 1) {
        await writeAudit(trx, ctx, {
          action: 'reports.exported', resourceType: 'report', ...meta,
          details: { from: q.from, to: q.to, rows: rows.length - 1, groupId: q.groupId ?? null, categoryId: q.categoryId ?? null },
        });
      }
      return rows;
    });
    if (!result) throw apiError.resourceNotFound();
    if (result === 'denied') throw apiError.permissionDenied();
    if (result.length === 1) throw apiError.conflict('nothing_to_export', 'Rien à exporter pour cette période.');
    return { name: `${CSV[q.lang].file}-${q.from}-${q.to}.csv`, type: 'text/csv; charset=utf-8', content: Buffer.from(toCsv(result, q.lang)) };
  }

  /** `null` : groupe ou activité introuvable, ou groupe hors de portée. */
  private async load(trx: Trx, ctx: RequestContext, q: AnalyticsQuery, months: string[]): Promise<Loaded | null> {
    const me = ctx.membershipId;
    const { rows: [rights] } = await sql<Rights>`
      with granted as (
        select p.code, iam.can(${me}, p.code) as allowed, iam.can_company(${me}, p.code) as everywhere, p.entitlement_key is null or billing.entitlement(${ctx.companyId}, p.entitlement_key) = 'true'::jsonb as included
        from iam.permission p where p.code in ('attendance.review', 'leave.review', 'reports.export'))
      select bool_or(allowed and included) filter (where code = 'attendance.review') as hours,
             bool_or(allowed and included) filter (where code = 'leave.review') as leave,
             coalesce(bool_and(everywhere) filter (where allowed and included and code <> 'reports.export'), false) as "wholeCompany",
             (select case when not allowed then null when included then 'available' else 'not_in_plan' end from granted where code = 'reports.export') as export
      from granted`.execute(trx);
    const { rows: everyone } = await sql<Person>`
      select * from (
        select p.id, p.first_name as "firstName", p.last_name as "lastName", p.employee_number as number,
               ${rights.hours} and iam.can(${me}, 'attendance.review', p.id) as hours,
               ${rights.leave} and iam.can(${me}, 'leave.review', p.id) as leave,
               ${rights.export === 'available'} and iam.can(${me}, 'reports.export', p.id) as exportable,
               p.status <> 'archived' and (p.hired_on is null or p.hired_on < ${end(months)}) as "isActive"
        from hr.employee p) k
      where k.hours or k.leave order by "lastName", "firstName", id`.execute(trx);

    // Un groupe n'est proposé que si tous ses membres sont visibles : sinon son total serait faux sans le dire.
    const { rows: allGroups } = await sql<Loaded['groups'][number]>`
      select t.id, t.name, array(select tm.employee_id::text from org.team_member tm join hr.employee e on e.id = tm.employee_id
                                 where tm.team_id = t.id and tm.valid_during @> current_date and e.status <> 'archived') as members
      from org.team t where t.archived_at is null order by lower(t.name), t.id`.execute(trx);
    const visible = new Set(everyone.map((p) => p.id));
    const groups = allGroups.filter((g) => g.members.length > 0 && g.members.every((id) => visible.has(id)));
    const { rows: activities } = rights.hours
      ? await sql<Named>`select w.id, ${shownName('work', 'w')} as name from worktime.work_category w order by lower(${shownName('work', 'w')}), w.id`.execute(trx)
      : { rows: [] };

    const group = q.groupId ? groups.find((g) => g.id === q.groupId) : undefined;
    if ((q.groupId && !group) || (q.categoryId && !activities.some((a) => a.id === q.categoryId))) return null;
    const people = group ? everyone.filter((p) => group.members.includes(p.id)) : everyone;
    return {
      rights, people, groups, activities,
      hours: await this.hours(trx, people.filter((p) => p.hours).map((p) => p.id), q, months),
      leave: await this.leave(trx, ctx, people.filter((p) => p.leave).map((p) => p.id), months),
    };
  }

  private async hours(trx: Trx, ids: string[], q: AnalyticsQuery, months: string[]): Promise<HoursRow[]> {
    const { rows } = await sql<HoursRow>`
      select e.employee_id as id, to_char(e.work_date, 'YYYY-MM') as month, coalesce(sum(e.validated_minutes), 0)::integer as minutes,
             coalesce(sum(e.declared_minutes) filter (where e.status not in ('confirmed','closed')), 0)::integer as pending
      from worktime.time_entry e join worktime.time_entry_version v on v.time_entry_id = e.id and v.version_no = e.current_version_no
      where ${counted(ids, q, months)} group by 1, 2`.execute(trx);
    return rows;
  }

  private async activities(trx: Trx, ids: string[], q: AnalyticsQuery, months: string[]): Promise<Analytics['activities']> {
    const { rows } = await sql<NonNullable<Analytics['activities']>[number]>`
      select w.id, ${shownName('work', 'w')} as name, sum(e.validated_minutes)::integer as minutes, count(*)::integer as entries
      from worktime.time_entry e join worktime.time_entry_version v on v.time_entry_id = e.id and v.version_no = e.current_version_no
      left join lateral unnest(v.category_ids) c (id) on true
      left join worktime.work_category w on w.id = c.id
      where ${counted(ids, q, months)} and e.validated_minutes > 0
      group by w.id order by minutes desc, 2 nulls last, w.id`.execute(trx);
    return rows;
  }

  private async weekdays(trx: Trx, ids: string[], q: AnalyticsQuery, months: string[]): Promise<number[]> {
    const { rows } = await sql<{ day: number; minutes: number }>`
      select extract(isodow from e.work_date)::integer as day, coalesce(sum(e.validated_minutes), 0)::integer as minutes
      from worktime.time_entry e join worktime.time_entry_version v on v.time_entry_id = e.id and v.version_no = e.current_version_no
      where ${counted(ids, q, months)} group by 1`.execute(trx);
    return Array.from({ length: 7 }, (_, i) => rows.find((r) => r.day === i + 1)?.minutes ?? 0);
  }

  /** Jours accordés : seulement ceux de chaque mois, jusqu'au départ de la personne (même calcul que la clôture du mois). */
  private async leave(trx: Trx, ctx: RequestContext, ids: string[], months: string[]): Promise<LeaveRow[]> {
    const { rows } = await sql<LeaveRow>`
      select * from (
        select r.employee_id as id, m.month, x.name, t.is_paid as "isPaid",
               sum(case when r.starts_on >= b.first and r.ends_on <= b.last then r.quantity
                        else absence.count_days(r.company_id, greatest(r.starts_on, b.first), least(r.ends_on, b.last),
                                                r.starts_half_day and r.starts_on >= b.first, r.ends_half_day and r.ends_on <= b.last) end)::float8 as days
        from absence.leave_request r join absence.leave_type t on t.id = r.leave_type_id join hr.employee p on p.id = r.employee_id
        cross join unnest(${months}::text[]) m (month)
        cross join lateral (select (m.month || '-01')::date as first, least(((m.month || '-01')::date + interval '1 month')::date - 1, p.left_on) as last) b
        cross join lateral (select case when not t.is_confidential or iam.can(${ctx.membershipId}, 'leave.adjust_balance', p.id) then ${shownName('leave', 't')} end as name) x
        where r.employee_id = any(${ids}::uuid[]) and r.status = 'approved' and r.starts_on <= b.last and r.ends_on >= b.first
        group by 1, 2, 3, 4) k where k.days > 0`.execute(trx);
    return rows;
  }

  private summary({ rights, people, groups, activities, hours, leave }: Loaded, q: AnalyticsQuery, months: string[]): Omit<Analytics, 'activities' | 'weekdays'> {
    const [hoursOf, leaveOf] = [byPerson(hours), byPerson(leave)];
    const byId = new Map(people.map((p) => [p.id, {
      id: p.id, firstName: p.firstName, lastName: p.lastName, isActive: p.isActive,
      minutes: p.hours ? sum(hoursOf(p.id).map((h) => h.minutes)) : null,
      pendingMinutes: p.hours ? sum(hoursOf(p.id).map((h) => h.pending)) : null,
      minutesByMonth: p.hours ? months.map((m) => hoursOf(p.id).find((h) => h.month === m)?.minutes ?? 0) : null,
      days: p.leave ? sum(leaveOf(p.id).map((l) => l.days)) : null,
      daysByMonth: p.leave ? months.map((m) => sum(leaveOf(p.id).filter((l) => l.month === m).map((l) => l.days))) : null,
    }]));
    /** Un total n'existe que si tout le monde y est compté. */
    const total = (values: (number | null)[]) => (values.some((v) => v === null) ? null : sum(values as number[]));
    const types = new Map<string, { name: string | null; isPaid: boolean; days: number }>();
    for (const l of leave) {
      const key = JSON.stringify([l.name, l.isPaid]);
      types.set(key, { name: l.name, isPaid: l.isPaid, days: (types.get(key)?.days ?? 0) + l.days });
    }
    return {
      wholeCompany: rights.wholeCompany,
      months: months.map((month) => {
        const h = hours.filter((x) => x.month === month);
        return {
          month,
          minutes: rights.hours ? sum(h.map((x) => x.minutes)) : null,
          pendingMinutes: rights.hours ? sum(h.map((x) => x.pending)) : null,
          people: rights.hours ? h.filter((x) => x.minutes > 0).length : null,
          days: rights.leave ? sum(leave.filter((l) => l.month === month).map((l) => l.days)) : null,
        };
      }),
      // Une personne en poste sans aucune heure reste visible ; une fiche archivée n'apparaît que si elle compte dans la période.
      people: people.filter((p) => p.isActive || hoursOf(p.id).some((h) => h.minutes + h.pending > 0) || leaveOf(p.id).length > 0).map((p) => byId.get(p.id)!),
      groups: q.groupId ? [] : groups.map((g) => ({
        id: g.id, name: g.name, people: g.members.length,
        minutes: rights.hours ? total(g.members.map((id) => byId.get(id)!.minutes)) : null,
        days: rights.leave ? total(g.members.map((id) => byId.get(id)!.days)) : null,
      })),
      absenceTypes: rights.leave ? [...types.values()].sort((a, b) => b.days - a.days || (a.name ?? '').localeCompare(b.name ?? '')) : null,
      filters: { groups: groups.map(({ id, name }) => ({ id, name })), activities },
      export: rights.export,
    };
  }
}

/** Premier jour après la période. */
const end = (months: string[]) => sql`(${`${months[months.length - 1]}-01`}::date + interval '1 month')::date`;

/** Déclarations `e` (version courante `v`) comptées. */
const counted = (ids: string[], q: AnalyticsQuery, months: string[]) => sql`
  e.employee_id = any(${ids}::uuid[]) and e.work_date >= ${`${months[0]}-01`}::date and e.work_date < ${end(months)}
  and not e.is_cancelled and ${q.categoryId ? sql`${q.categoryId}::uuid = any(v.category_ids)` : sql`true`}`;

const CSV: Record<Lang, { file: string; columns: string[] }> = {
  fr: { file: 'heures-et-absences', columns: ['Mois', 'Matricule', 'Nom', 'Prénom', 'Heures validées', 'Heures à confirmer', 'Jours d\'absence'] },
  en: { file: 'hours-and-absences', columns: ['Month', 'Employee number', 'Last name', 'First name', 'Approved hours', 'Hours to approve', 'Days absent'] },
};

/** Une cellule vide : partie que le lecteur n'a pas le droit de voir pour cette personne. */
function exportRows({ people, hours, leave }: Loaded, months: string[], lang: Lang): Cell[][] {
  const [hoursOf, leaveOf] = [byPerson(hours), byPerson(leave)];
  const decimal = (minutes: number): Cell => ({ number: (minutes / 60).toFixed(2) });
  return [CSV[lang].columns, ...months.flatMap((month) => people.filter((p) => p.exportable).flatMap((p): Cell[][] => {
    const h = hoursOf(p.id).find((x) => x.month === month) ?? { minutes: 0, pending: 0 };
    const days = sum(leaveOf(p.id).filter((l) => l.month === month).map((l) => l.days));
    if (h.minutes + h.pending + days === 0) return [];
    return [[month, p.number, p.lastName, p.firstName, p.hours ? decimal(h.minutes) : null, p.hours ? decimal(h.pending) : null, p.leave ? { number: String(days) } : null]];
  }))];
}
