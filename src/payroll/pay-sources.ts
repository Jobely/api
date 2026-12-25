import { Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import { DbService, Trx } from '../database/db.service';
import type { RequestContext } from '../database/request-context';
import {
  addDays, addMonths, computePay, ContributionRule, FrozenPay, Gap, gapOf, monthEnd, monthStart, noGap, PayAlert, PayBasis, PayInput, PayLine, PersonSources,
} from './pay-engine';
import { PayrollCrypto } from './payroll-crypto';
import type { PayrollSettings } from './payroll-settings';
import type { CompensationType } from './dto/compensation.dto';

/** Un écart est recherché sur les mois validés de l'année écoulée. */
const LOOK_BACK_MONTHS = 12;

export interface PayPerson { id: string; firstName: string; lastName: string; membershipId: string | null; archived: boolean }
export interface StoredPay {
  status: 'prepared' | 'validated';
  lines: PayLine[];
  total: number;
  basis: PayBasis;
  preparedByMembershipId: string | null;
  preparedAt: Date | null;
  preparedBy: string | null;
  validatedAt: Date | null;
  validatedBy: string | null;
}
export interface PersonPay {
  person: PayPerson;
  /** Calcul du moment ; pour une paie validée, le détail figé. */
  lines: PayLine[];
  total: number;
  alerts: PayAlert[];
  basis: PayBasis;
  stored: StoredPay | null;
  /** Empreinte de ce qui est affiché, renvoyée au moment de préparer ou valider. */
  version: string;
  /** Paie validée : écart apparu depuis, proposé sur un mois suivant. */
  gap: Gap;
  /** Rien à payer ni à décider ce mois-ci. */
  empty: boolean;
  hasHourly: boolean;
}
const NO_GAP: Gap = { amount: 0, employee: 0, employer: 0 };

interface Sheet { month: string; stored: StoredPay }

/** Rassemble ce dont dépend la paie d'un mois, puis applique le moteur. Seul lecteur des montants de paie. */
@Injectable()
export class PaySources {
  constructor(private readonly db: DbService, private readonly crypto: PayrollCrypto) {}

  async load(trx: Trx, ctx: RequestContext, month: string, settings: PayrollSettings, employeeId: string | null = null): Promise<PersonPay[]> {
    const first = monthStart(month);
    const last = monthEnd(month);
    const from = monthStart(addMonths(month, -LOOK_BACK_MONTHS));
    const only = (column: string) => (employeeId ? sql`and ${sql.ref(column)} = ${employeeId}` : sql``);

    const { rows: people } = await sql<PayPerson & { hiredOn: string | null; leftOn: string | null }>`
      select e.id, e.first_name as "firstName", e.last_name as "lastName", e.membership_id as "membershipId", e.status = 'archived' as archived,
             e.hired_on::text as "hiredOn", e.left_on::text as "leftOn"
      from hr.employee e where true ${only('e.id')} order by e.last_name, e.first_name, e.id`.execute(trx);
    const { rows: minutes } = await sql<{ employee: string; day: string; minutes: number }>`
      select t.employee_id as employee, t.work_date::text as day, sum(t.validated_minutes)::integer as minutes
      from worktime.time_entry t where t.work_date between ${addDays(from, -6)}::date and ${last}::date and t.status in ('confirmed','closed') ${only('t.employee_id')}
      group by 1, 2`.execute(trx);
    const { rows: absences } = await sql<{ employee: string; status: string; start: string; end: string; startHalf: boolean; endHalf: boolean }>`
      select r.employee_id as employee, r.status, r.starts_on::text as start, r.ends_on::text as end, r.starts_half_day as "startHalf", r.ends_half_day as "endHalf"
      from absence.leave_request r join absence.leave_type t on t.id = r.leave_type_id
      where not t.is_paid and r.status in ('approved','pending') and r.starts_on <= ${last}::date and r.ends_on >= ${from}::date ${only('r.employee_id')}`.execute(trx);
    const { rows: pendingHours } = await sql<{ employee: string; count: number }>`
      select t.employee_id as employee, count(*)::integer as count from worktime.time_entry t
      where t.work_date between ${first}::date and ${last}::date and t.status not in ('confirmed','closed') ${only('t.employee_id')} group by 1`.execute(trx);
    const { rows: calendar } = await sql<{ day: string; worked: number }>`
      select d::date::text as day, absence.count_days(${ctx.companyId}, d::date, d::date, false, false)::float8 as worked
      from generate_series(${first}::timestamp, ${last}::timestamp, interval '1 day') d`.execute(trx);
    const common: PayBasis = {
      calendar: Object.fromEntries(calendar.filter((d) => d.worked > 0).map((d) => [d.day, d.worked])),
      weeklyMinutes: Math.round(settings.overtimeWeeklyHours * 60), overtimePercent: settings.overtimePercent,
    };

    const { compensations, inputs, sheets, contributions } = await this.db.asPayroll(trx, async () => ({
      compensations: await this.compensations(trx, ctx, employeeId),
      inputs: await this.inputs(trx, ctx, from, last, employeeId),
      sheets: await this.sheets(trx, ctx, employeeId),
      contributions: await this.contributions(trx, first),
    }));

    return people.flatMap((row) => {
      const { hiredOn, leftOn, ...person } = row;
      const basis: PayBasis = { ...common, contributions: contributions.filter((c) => !c.excluded.includes(person.id)).map((c) => c.rule) };
      const own: PersonSources = {
        hiredOn, leftOn, compensations: compensations.get(person.id) ?? [],
        minutes: Object.fromEntries(minutes.filter((m) => m.employee === person.id).map((m) => [m.day, m.minutes])),
        unpaid: absences.filter((a) => a.employee === person.id && a.status === 'approved'),
      };
      const inputsOf = (m: string) => inputs.get(`${person.id}:${m}`) ?? new Map<string, PayInput>();
      const all = sheets.get(person.id) ?? [];
      const validated = all.filter((s) => s.stored.status === 'validated').map((s): FrozenPay => ({ month: s.month, lines: s.stored.lines, basis: s.stored.basis }));
      const paidElsewhere = (m: string) => (key: string) =>
        validated.filter((f) => f.month !== m).flatMap((f) => f.lines).filter((l) => l.key === key).reduce((sum, l) => sum + (l.amount ?? 0), 0);
      const gap = (f: FrozenPay) => gapOf(f, own, inputsOf(f.month), validated.filter((o) => o !== f), paidElsewhere(f.month));

      const stored = all.find((s) => s.month === month)?.stored ?? null;
      const hasHourly = own.compensations.some((c) => c.type === 'hourly' && c.startsOn <= last && (c.endedOn === null || c.endedOn >= first));
      if (stored?.status === 'validated') {
        const change = gap(validated.find((f) => f.month === month)!);
        return [{
          person, stored, basis: stored.basis, lines: stored.lines, total: stored.total, alerts: noGap(change) ? [] : [{ code: 'changed_since' as const }],
          version: this.version(stored.lines, stored.total), gap: change, empty: false, hasHourly,
        }];
      }

      const gaps = validated.filter((f) => f.month < month && f.month >= from.slice(0, 7)).sort((a, b) => a.month.localeCompare(b.month))
        .map((f) => ({ month: f.month, ...gap(f) }));
      const pay = computePay(month, own, basis, inputsOf(month), paidElsewhere(month), gaps);
      const waiting = pendingHours.find((h) => h.employee === person.id)?.count ?? 0;
      if (hasHourly && waiting > 0) pay.alerts.push({ code: 'hours_pending', count: waiting });
      const asked = absences.filter((a) => a.employee === person.id && a.status === 'pending' && a.start <= last && a.end >= first).length;
      if (asked > 0 && own.compensations.some((c) => c.type === 'monthly_salary')) pay.alerts.push({ code: 'leave_pending', count: asked });
      const empty = pay.lines.every((l) => l.amount === 0 && !l.overridden && l.kind === 'compensation' && l.type === 'fixed_contract');
      const away = (leftOn !== null && leftOn < first) || (hiredOn !== null && hiredOn > last);
      if (away && empty && !stored) return [];
      return [{ person, stored, basis, ...pay, version: this.version(pay.lines, pay.total), gap: NO_GAP, empty, hasHourly }];
    });
  }

  /** Empreinte à clé : ne révèle rien des montants. */
  version(lines: PayLine[], total: number): string {
    return this.crypto.fingerprint(JSON.stringify({ lines, total }));
  }

  // ------------------------------------------------------------------ lectures sous jobly_payroll
  private async compensations(trx: Trx, ctx: RequestContext, employeeId: string | null) {
    const { rows } = await sql<{
      employee: string; id: string; type: CompensationType; label: string | null; endedOn: string | null; no: number; from: string; data: Buffer | null; keyId: string | null;
    }>`
      select a.employee_id as employee, a.id, a.compensation_type as type, a.label, a.ended_on::text as "endedOn",
             v.version_no as no, v.effective_from::text as from, v.parameters_enc as data, v.key_id as "keyId"
      from payroll.compensation_arrangement a join payroll.compensation_arrangement_version v on v.arrangement_id = a.id
      where (${employeeId}::uuid is null or a.employee_id = ${employeeId}) order by a.created_at, a.id, v.version_no`.execute(trx);
    const byEmployee = new Map<string, PersonSources['compensations']>();
    for (const r of rows) {
      const list = byEmployee.get(r.employee) ?? [];
      byEmployee.set(r.employee, list);
      let item = list.find((c) => c.id === r.id);
      if (!item) list.push(item = { id: r.id, type: r.type, label: r.label, startsOn: r.from, endedOn: r.endedOn, versions: [] });
      if (r.from < item.startsOn) item.startsOn = r.from;
      const p = r.data && this.crypto.decrypt<{ amountMinor: string }>(r.data, r.keyId!, compensationContext(ctx, r.id, r.no, r.from));
      item.versions.push({ no: r.no, from: r.from, amount: p ? Number(p.amountMinor) : null });
    }
    return byEmployee;
  }

  /** Cotisations en vigueur ce mois-là : date d'effet la plus récente, puis dernière saisie. */
  private async contributions(trx: Trx, first: string): Promise<{ rule: ContributionRule; excluded: string[] }[]> {
    const { rows } = await sql<ContributionRule & { excluded: string[] }>`
      select c.id, v.name, v.mode, v.base_types as types, v.include_bonuses as bonuses, v.ceiling_minor::float8 as ceiling,
             coalesce(v.employee_percent * 1000, v.employee_minor)::float8 as employee, coalesce(v.employer_percent * 1000, v.employer_minor)::float8 as employer,
             array(select x.employee_id::text from payroll.contribution_exclusion x where x.version_id = v.id) as excluded
      from payroll.contribution c
      cross join lateral (select * from payroll.contribution_version w where w.contribution_id = c.id and w.effective_from <= ${first}::date
                          order by w.effective_from desc, w.version_no desc limit 1) v
      where c.ended_from is null or c.ended_from > ${first}::date order by c.created_at, c.id`.execute(trx);
    return rows.map(({ excluded, ...rule }) => ({ rule, excluded }));
  }

  /** Dernière version de chaque saisie, par personne et par mois, dans l'ordre où les lignes ont été ajoutées. */
  private async inputs(trx: Trx, ctx: RequestContext, from: string, last: string, employeeId: string | null) {
    const { rows } = await sql<{ employee: string; month: string; key: string; no: number; data: Buffer | null; keyId: string | null }>`
      select x.* from (
        select distinct on (i.pay_period_id, i.employee_id, i.line_key) i.employee_id as employee, to_char(lower(p.period), 'YYYY-MM') as month,
               i.line_key as key, i.version_no as no, i.data_enc as data, i.key_id as "keyId",
               min(i.created_at) over (partition by i.pay_period_id, i.employee_id, i.line_key) as since
        from payroll.pay_input i join payroll.pay_period p on p.id = i.pay_period_id
        where lower(p.period) between ${from}::date and ${last}::date and (${employeeId}::uuid is null or i.employee_id = ${employeeId})
        order by i.pay_period_id, i.employee_id, i.line_key, i.version_no desc) x
      order by x.since, x.key`.execute(trx);
    const byMonth = new Map<string, Map<string, PayInput>>();
    for (const r of rows) {
      if (!r.data) continue;
      const slot = `${r.employee}:${r.month}`;
      const map = byMonth.get(slot) ?? new Map<string, PayInput>();
      byMonth.set(slot, map);
      map.set(r.key, this.crypto.decrypt<PayInput>(r.data, r.keyId!, inputContext(ctx, r.month, r.employee, r.key, r.no)));
    }
    return byMonth;
  }

  private async sheets(trx: Trx, ctx: RequestContext, employeeId: string | null) {
    const { rows } = await sql<{
      employee: string; month: string; validated: boolean; data: Buffer; keyId: string; preparedByMembershipId: string | null;
      preparedAt: Date | null; preparedBy: string | null; validatedAt: Date | null; validatedBy: string | null;
    }>`
      select o.employee_id as employee, to_char(lower(p.period), 'YYYY-MM') as month, o.validation_status = 'validated' as validated,
             o.detail_enc as data, o.key_id as "keyId", o.prepared_by_membership_id as "preparedByMembershipId", o.prepared_at as "preparedAt", o.validated_at as "validatedAt",
             (select h.first_name || ' ' || h.last_name from hr.employee h where h.membership_id = o.prepared_by_membership_id) as "preparedBy",
             (select h.first_name || ' ' || h.last_name from hr.employee h where h.membership_id = o.validated_by_membership_id) as "validatedBy"
      from payroll.payment_obligation o join payroll.pay_period p on p.id = o.pay_period_id
      where o.detail_enc is not null and (${employeeId}::uuid is null or o.employee_id = ${employeeId})`.execute(trx);
    const byEmployee = new Map<string, Sheet[]>();
    for (const r of rows) {
      const { lines, total, basis } = this.crypto.decrypt<Pick<StoredPay, 'lines' | 'total' | 'basis'>>(r.data, r.keyId, sheetContext(ctx, r.month, r.employee));
      const { employee, month, validated, data: _data, keyId: _keyId, ...who } = r;
      const list = byEmployee.get(employee) ?? [];
      byEmployee.set(employee, list);
      list.push({ month, stored: { status: validated ? 'validated' : 'prepared', lines, total, basis, ...who } });
    }
    return byEmployee;
  }
}

/** Contextes de chiffrement : une valeur est illisible recopiée sur une autre ligne, personne ou entreprise. */
export const compensationContext = (ctx: RequestContext, id: string, no: number, from: string) => `compensation:${ctx.companyId}:${id}:${no}:${from}`;
export const inputContext = (ctx: RequestContext, month: string, employeeId: string, key: string, no: number) => `pay-input:${ctx.companyId}:${month}:${employeeId}:${key}:${no}`;
export const sheetContext = (ctx: RequestContext, month: string, employeeId: string) => `pay-sheet:${ctx.companyId}:${month}:${employeeId}`;
export const totalContext = (ctx: RequestContext, month: string, employeeId: string) => `pay-total:${ctx.companyId}:${month}:${employeeId}`;
