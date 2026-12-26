import { sql } from 'kysely';
import type { Trx } from '../database/db.service';
import type { RequestContext } from '../database/request-context';
import { KnownPerson, NameMask } from './name-mask';

/** Au-delà, le détail par personne est tronqué (et signalé comme tel) ; les totaux restent complets. */
const MAX_PEOPLE = 120;
const MAX_ACTIVITIES = 15;
const MAX_ABSENCES = 40;
const ABSENCE_DAYS = 30;

export interface Todo {
  hoursToReview: number;
  /** Ses propres heures, contestées ou à corriger. */
  hoursToAnswer: number;
  leaveToReview: number;
  /** AAAA-MM : dernier mois terminé, avec des heures, encore ouvert ; seulement pour qui peut clôturer. */
  monthToClose: string | null;
}

export async function monthToClose(trx: Trx, ctx: RequestContext): Promise<string | null> {
  const { rows } = await sql<{ month: string }>`
    select to_char(m.first, 'YYYY-MM') as month
    from (select (date_trunc('month', now() at time zone app.safe_timezone(c.default_timezone)) - interval '1 month')::date as first
          from platform.company c where c.id = ${ctx.companyId}) m
    where iam.can_company(${ctx.membershipId}, 'attendance.close_period')
      and not exists (select 1 from worktime.time_period p where p.status = 'closed' and p.period @> m.first)
      and exists (select 1 from worktime.time_entry e where e.work_date >= m.first and e.work_date < (m.first + interval '1 month')::date)`.execute(trx);
  return rows[0]?.month ?? null;
}

const hours = (minutes: number) => `${Math.floor(minutes / 60)} h ${String(minutes % 60).padStart(2, '0')}`;

/**
 * Ce que Jobe sait, limité à ce que l'utilisateur voit déjà dans l'application : mêmes droits, vérifiés personne par personne.
 * Jamais lus : rémunérations, types et motifs d'absence, commentaires, coordonnées. Les noms sont remplacés par des codes.
 */
export async function loadFacts(trx: Trx, ctx: RequestContext, todo: Todo): Promise<{ mask: NameMask; text: string }> {
  const { rows: people } = await sql<KnownPerson & { own: boolean; active: boolean; seesHours: boolean }>`
    select e.id, e.first_name as "firstName", e.last_name as "lastName", e.status <> 'archived' as active,
           e.membership_id is not distinct from ${ctx.membershipId}::uuid as own, k.hours as "seesHours", k.hours or k.leave as visible
    from hr.employee e
    cross join lateral (select e.status <> 'archived' and iam.can(${ctx.membershipId}, 'attendance.view', e.id) as hours,
                               e.status <> 'archived' and iam.can(${ctx.membershipId}, 'leave.review', e.id) as leave) k
    order by e.last_name, e.first_name, e.id`.execute(trx);
  const mask = new NameMask(people);
  const seen = people.filter((p) => p.seesHours);
  const ids = sql`${seen.map((p) => p.id)}::uuid[]`;

  const { rows: [d] } = await sql<{ today: string; month: string; previous: string; first: string }>`
    select t.today::text as today, to_char(t.today, 'YYYY-MM') as month, to_char(t.today - interval '1 month', 'YYYY-MM') as previous,
           (date_trunc('month', t.today) - interval '2 months')::date::text as first
    from (select (now() at time zone app.safe_timezone(c.default_timezone))::date as today from platform.company c where c.id = ${ctx.companyId}) t`.execute(trx);
  const entries = sql`worktime.time_entry e where e.employee_id = any(${ids}) and not e.is_cancelled and e.work_date >= ${d.first}::date`;
  const month = sql`to_char(e.work_date, 'YYYY-MM')`;

  // Une annulation compte 0 h, mais empêche aussi la clôture tant qu'elle n'est pas confirmée.
  const { rows: totals } = await sql<{ month: string; minutes: number; pending: number }>`
    select ${month} as month, coalesce(sum(e.declared_minutes) filter (where not e.is_cancelled), 0)::integer as minutes,
           (count(*) filter (where e.status not in ('confirmed','closed')))::integer as pending
    from worktime.time_entry e where e.employee_id = any(${ids}) and e.work_date >= ${d.first}::date group by 1 order by 1`.execute(trx);
  const { rows: activities } = await sql<{ month: string; name: string; minutes: number }>`
    select ${month} as month, app.shown_text('work.' || w.code, w.name) as name, sum(e.declared_minutes)::integer as minutes
    from worktime.time_entry e
    join worktime.time_entry_version v on v.time_entry_id = e.id and v.version_no = e.current_version_no
    cross join lateral unnest(v.category_ids) c (id)
    join worktime.work_category w on w.id = c.id
    where e.employee_id = any(${ids}) and not e.is_cancelled and to_char(e.work_date, 'YYYY-MM') in (${d.month}, ${d.previous})
    group by 1, w.id order by 1 desc, 3 desc`.execute(trx);
  const { rows: byPerson } = await sql<{ id: string; current: number; previous: number; pending: number }>`
    select e.employee_id as id, coalesce(sum(e.declared_minutes) filter (where ${month} = ${d.month}), 0)::integer as current,
           coalesce(sum(e.declared_minutes) filter (where ${month} = ${d.previous}), 0)::integer as previous,
           (count(*) filter (where e.status not in ('confirmed','closed')))::integer as pending
    from ${entries} group by 1`.execute(trx);
  const { rows: missing } = await sql<{ id: string; days: number }>`
    select employee_id as id, days from platform.visible_days_without_hours(date_trunc('month', ${d.today}::date)::date, ${d.today}::date - 1)`.execute(trx);
  const { rows: absences } = await sql<{ id: string; start: string; end: string }>`
    select r.employee_id as id, r.starts_on::text as start, r.ends_on::text as "end"
    from absence.leave_request r join hr.employee p on p.id = r.employee_id and p.status <> 'archived'
    where r.status = 'approved' and r.ends_on >= ${d.today}::date and r.starts_on <= ${d.today}::date + ${ABSENCE_DAYS}::integer
      and iam.can(${ctx.membershipId}, 'leave.review', p.id)
    order by r.starts_on, r.id limit ${MAX_ABSENCES + 1}`.execute(trx);

  const hoursOf = new Map(byPerson.map((r) => [r.id, r]));
  const missingOf = new Map(missing.map((r) => [r.id, r.days]));
  const activityLines = [d.month, d.previous].map((m) => {
    const list = activities.filter((a) => a.month === m).slice(0, MAX_ACTIVITIES);
    return list.length ? `- ${m} : ${list.map((a) => `${mask.hide(a.name)} ${hours(a.minutes)}`).join(' ; ')}` : null;
  });
  const text = [
    `Date du jour : ${d.today}. Mois en cours (incomplet) : ${d.month}. Mois précédent : ${d.previous}.`,
    `À faire par l'utilisateur : ${todo.hoursToReview} déclaration(s) d'heures à contrôler ; ${todo.leaveToReview} demande(s) d'absence à décider ; `
      + `${todo.hoursToAnswer} de ses propres déclarations à revoir ; ${todo.monthToClose ? `mois ${todo.monthToClose} à clôturer` : 'aucun mois à clôturer'}.`,
    `Collaborateurs dont l'utilisateur voit les heures : ${seen.length}.`,
    '', 'Heures déclarées par mois, au total :', ...(totals.length ? totals.map((t) => `- ${t.month} : ${hours(t.minutes)}, ${t.pending} déclaration(s) pas encore confirmée(s)`) : ['- aucune']),
    '', 'Heures par activité (une déclaration peut compter dans plusieurs activités) :', ...activityLines.filter((l): l is string => l !== null),
    '', 'Par personne : heures du mois en cours | heures du mois précédent | déclarations pas encore confirmées sur 3 mois | jours ouvrés sans déclaration ce mois-ci',
    ...seen.slice(0, MAX_PEOPLE).map((p) => {
      const h = hoursOf.get(p.id);
      return `- ${mask.code(p.id)}${p.own ? ' (l\'utilisateur)' : ''} : ${hours(h?.current ?? 0)} | ${hours(h?.previous ?? 0)} | ${h?.pending ?? 0} | ${missingOf.get(p.id) ?? 0}`;
    }),
    seen.length > MAX_PEOPLE ? `- liste incomplète : ${seen.length - MAX_PEOPLE} personne(s) non détaillée(s)` : null,
    '', `Absences accordées, en cours ou dans les ${ABSENCE_DAYS} jours :`,
    ...(absences.length ? absences.slice(0, MAX_ABSENCES).map((a) => `- ${mask.code(a.id)} du ${a.start} au ${a.end}`) : ['- aucune']),
    absences.length > MAX_ABSENCES ? '- liste incomplète' : null,
  ].filter((l) => l !== null).join('\n');
  return { mask, text };
}
