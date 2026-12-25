import type { CompensationType } from './dto/compensation.dto';

/**
 * Calcul de la paie d'un mois : fonctions pures, sans base ni horloge.
 * Les montants sont des entiers dans la plus petite unité de la devise ; chaque ligne est arrondie une seule fois.
 * Jobely propose, l'entreprise décide : toute ligne calculée peut être remplacée, et garde la valeur proposée.
 */
export type ExtraKind = 'bonus' | 'reimbursement' | 'advance' | 'deduction';
export type LineKind = 'compensation' | 'unpaid_absence' | 'overtime' | 'adjustment' | 'contribution' | 'employer_contribution' | ExtraKind;
const DEDUCTED: readonly LineKind[] = ['unpaid_absence', 'advance', 'deduction', 'contribution'];
/** À la charge de l'entreprise : montré à part, jamais compté dans ce que reçoit la personne. */
const EMPLOYER_KIND: LineKind = 'employer_contribution';

export interface PayLine {
  key: string;
  kind: LineKind;
  type?: CompensationType;
  label?: string;
  /** Effet sur le total, négatif pour une déduction ; null : une quantité reste à saisir. */
  amount: number | null;
  /** Valeur calculée, si elle a été remplacée ou reste modifiable ; null : rien à proposer. */
  proposed: number | null;
  overridden: boolean;
  rate?: number;
  minutes?: number;
  quantity?: number; // centièmes : 150 = 1,5 jour ou mission
  days?: number; // jours travaillés comptés, ou jours d'absence
  ofDays?: number; // jours travaillés du mois
  percent?: number; // majoration, ou taux de la cotisation
  base?: number; // cotisation en pourcentage : montant sur lequel elle est calculée
  month?: string; // mois corrigé par une régularisation
  covers?: number; // écart réglé, même si l'entreprise a choisi un autre montant
  employee?: number; // régularisation : dont cotisations du collaborateur (positif : à reverser en plus)
  employer?: number; // régularisation : cotisations de l'entreprise, hors total
  agreed?: number; // forfait : total convenu
  alreadyPaid?: number; // forfait : déjà validé sur d'autres mois
  reason?: string;
}
export type AlertCode =
  | 'quantity_missing' | 'several_hourly' | 'no_hours' | 'hours_pending' | 'leave_pending' | 'overtime'
  | 'fixed_exceeded' | 'negative_total' | 'changed_since';
export interface PayAlert { code: AlertCode; count?: number }
/** Tant qu'elles subsistent, le mois de cette personne ne peut pas être validé. */
export const BLOCKING: readonly AlertCode[] = ['quantity_missing', 'negative_total'];

export interface Version { no: number; from: string; amount: number | null }
export interface CompensationSource {
  id: string; type: CompensationType; label: string | null; startsOn: string; endedOn: string | null; versions: Version[];
}
export interface Absence { start: string; end: string; startHalf: boolean; endHalf: boolean }
/** Saisie d'une ligne ; `label` et `kind` pour les lignes ajoutées. */
export interface PayInput { amount?: number; quantity?: number; minutes?: number; reason?: string; label?: string; kind?: ExtraKind }

/** Règles et calendrier du mois, figés avec la paie : un réglage changé plus tard ne crée pas de faux écart. */
export interface PayBasis {
  calendar: Record<string, number>; weeklyMinutes: number; overtimePercent: number | null;
  /** Cotisations de cette personne ; absent des paies validées avant leur création. */
  contributions?: ContributionRule[];
}
/** Parts en millièmes de pour cent (« percent ») ou dans la plus petite unité de la devise (« fixed »). */
export interface ContributionRule {
  id: string; name: string; mode: 'percent' | 'fixed'; employee: number | null; employer: number | null;
  types: CompensationType[]; bonuses: boolean; ceiling: number | null;
}

export interface PersonSources {
  hiredOn: string | null;
  leftOn: string | null;
  compensations: CompensationSource[];
  minutes: Record<string, number>; // heures validées par jour
  unpaid: Absence[]; // absences non payées accordées
}
export interface FrozenPay { month: string; lines: PayLine[]; basis: PayBasis }

export interface PayComputation { lines: PayLine[]; total: number; alerts: PayAlert[] }

// ---------------------------------------------------------------- dates (AAAA-MM-JJ, sans fuseau)
export const addDays = (day: string, n: number): string => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
export const monthStart = (month: string): string => `${month}-01`;
export const addMonths = (month: string, n: number): string => {
  const [y, m] = month.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1 + n, 1)).toISOString().slice(0, 7);
};
export const monthEnd = (month: string): string => addDays(monthStart(addMonths(month, 1)), -1);
const sundayOf = (day: string): string => addDays(day, (7 - new Date(`${day}T00:00:00Z`).getUTCDay()) % 7);
const later = (a: string, b: string | null) => (b !== null && b > a ? b : a);
const earlier = (a: string, b: string | null) => (b !== null && b < a ? b : a);
function* days(from: string, to: string): Generator<string> {
  for (let d = from; d <= to; d = addDays(d, 1)) yield d;
}

/** Division entière arrondie au plus proche (la moitié vers le haut), sans perte sur les grands montants. */
export function divideRound(numerator: bigint, denominator: bigint): number {
  const half = numerator < 0n ? -denominator : denominator;
  return Number((2n * numerator + half) / (2n * denominator));
}
const big = (n: number) => BigInt(Math.round(n));

/** Montant en vigueur ce jour-là : date d'effet la plus récente, puis dernière saisie. */
function rateAt(c: CompensationSource, day: string): number {
  let best: Version | undefined;
  for (const v of c.versions) if (v.from <= day && (!best || v.from > best.from || (v.from === best.from && v.no > best.no))) best = v;
  return best?.amount ?? 0;
}

/** Jours d'absence (en demi-journées) d'un jour travaillé, comme absence.count_days. */
function absentOn(day: string, worked: number, absences: Absence[]): number {
  let total = 0;
  for (const a of absences) {
    if (day < a.start || day > a.end) continue;
    total += Math.max(worked - (a.startHalf && day === a.start ? 0.5 : 0) - (a.endHalf && day === a.end ? 0.5 : 0), 0);
  }
  return Math.min(total, worked);
}

/**
 * Lignes d'un mois, sans régularisation. `paidElsewhere` : part d'un forfait déjà validée sur d'autres mois.
 */
export function computeLines(
  month: string, p: PersonSources, basis: PayBasis, inputs: ReadonlyMap<string, PayInput>, paidElsewhere: (key: string) => number = () => 0,
): { lines: PayLine[]; alerts: PayAlert[] } {
  const first = monthStart(month);
  const last = monthEnd(month);
  const present = { from: later(first, p.hiredOn), to: earlier(last, p.leftOn) };
  const workingDays = Object.values(basis.calendar).reduce((sum, d) => sum + d, 0);
  const lines: PayLine[] = [];
  const alerts: PayAlert[] = [];
  const span = (c: CompensationSource) => ({ from: later(present.from, c.startsOn), to: earlier(present.to, c.endedOn) });
  const covers = (c: CompensationSource, day: string) => day >= c.startsOn && (c.endedOn === null || day <= c.endedOn);
  const active = p.compensations.filter((c) => c.type !== 'volunteer' && span(c).from <= span(c).to);
  const hourly = p.compensations.filter((c) => c.type === 'hourly');

  const push = (line: Omit<PayLine, 'amount' | 'overridden'>, input: PayInput | undefined) => {
    const sign = DEDUCTED.includes(line.kind) ? -1 : 1;
    const amount = input?.amount !== undefined ? sign * input.amount : line.proposed;
    lines.push({ ...line, amount: amount === 0 ? 0 : amount, overridden: input !== undefined, ...(input?.reason ? { reason: input.reason } : {}) });
  };

  // Deux rémunérations à l'heure le même jour : rien ne dit laquelle ces heures concernent.
  const ambiguous = [...days(first, last)].some((d) => (p.minutes[d] ?? 0) > 0 && hourly.filter((c) => covers(c, d)).length > 1);
  if (ambiguous) alerts.push({ code: 'several_hourly' });
  let missing = false;

  for (const c of active) {
    const key = `comp-${c.id}`;
    const input = inputs.get(key);
    const { from, to } = span(c);
    const base = { key, kind: 'compensation' as const, type: c.type, ...(c.label ? { label: c.label } : {}) };
    const rate = rateAt(c, to);
    switch (c.type) {
      case 'monthly_salary':
      case 'stipend': {
        // Mois incomplet ou montant changé en cours de mois : au prorata des jours travaillés.
        let counted = 0;
        let weighted = 0n;
        let constant = true;
        for (const d of days(from, to)) {
          const worked = basis.calendar[d] ?? 0;
          counted += worked;
          weighted += big(rateAt(c, d)) * big(worked * 2);
          constant &&= rateAt(c, d) === rate;
        }
        const whole = counted === workingDays;
        const proposed = whole && constant ? rate : divideRound(weighted, big(workingDays * 2));
        push({ ...base, rate, proposed, ...(whole ? {} : { days: counted, ofDays: workingDays }) }, input);
        if (c.type === 'monthly_salary') {
          let absent = 0;
          let lost = 0n;
          for (const d of days(from, to)) {
            const a = absentOn(d, basis.calendar[d] ?? 0, p.unpaid);
            absent += a;
            lost += big(rateAt(c, d)) * big(a * 2);
          }
          if (absent > 0) {
            const absenceKey = `absence-${c.id}`;
            push({
              key: absenceKey, kind: 'unpaid_absence', ...(c.label ? { label: c.label } : {}), rate, days: absent, ofDays: workingDays,
              proposed: -divideRound(lost, big(workingDays * 2)),
            }, inputs.get(absenceKey));
          }
        }
        break;
      }
      case 'hourly': {
        let minutes = 0;
        let weighted = 0n;
        for (const d of days(from, to)) {
          minutes += p.minutes[d] ?? 0;
          weighted += big(p.minutes[d] ?? 0) * big(rateAt(c, d));
        }
        const proposed = ambiguous ? null : divideRound(weighted, 60n);
        if (input?.minutes !== undefined) {
          const amount = divideRound(big(input.minutes) * big(rate), 60n);
          lines.push({ ...base, rate, minutes: input.minutes, amount, proposed, overridden: true, ...(input.reason ? { reason: input.reason } : {}) });
        } else {
          lines.push({ ...base, rate, ...(ambiguous ? {} : { minutes }), amount: proposed, proposed, overridden: false });
          if (ambiguous) missing = true;
          else if (minutes === 0) alerts.push({ code: 'no_hours' });
        }
        break;
      }
      case 'daily':
      case 'per_mission': {
        const amount = input?.quantity === undefined ? null : divideRound(big(input.quantity) * big(rate), 100n);
        if (amount === null) missing = true;
        lines.push({
          ...base, rate, amount, proposed: null, overridden: input !== undefined,
          ...(input?.quantity === undefined ? {} : { quantity: input.quantity }), ...(input?.reason ? { reason: input.reason } : {}),
        });
        break;
      }
      case 'fixed_contract': {
        const alreadyPaid = paidElsewhere(key);
        if (alreadyPaid >= rate && !input) break;
        push({ ...base, agreed: rate, alreadyPaid, proposed: 0 }, input);
        if (alreadyPaid + (input?.amount ?? 0) > rate) alerts.push({ code: 'fixed_exceeded' });
        break;
      }
    }
  }

  // Heures supplémentaires : une semaine compte dans le mois où elle se termine (ou dans celui du départ).
  const weeks = new Map<string, { minutes: number; lastDay: string }>();
  for (const d of days(addDays(first, -6), last)) {
    const minutes = p.minutes[d] ?? 0;
    if (minutes === 0) continue;
    const sunday = sundayOf(d);
    const ends = p.leftOn !== null && p.leftOn >= addDays(sunday, -6) ? earlier(sunday, p.leftOn) : sunday;
    if (ends < first || ends > last) continue;
    const week = weeks.get(sunday) ?? { minutes: 0, lastDay: d };
    weeks.set(sunday, { minutes: week.minutes + minutes, lastDay: d });
  }
  let unpaidOvertime = 0;
  const extraHours = new Map<CompensationSource, { minutes: number; weighted: bigint }>();
  for (const week of weeks.values()) {
    const over = week.minutes - basis.weeklyMinutes;
    if (over <= 0) continue;
    const paidBy = hourly.filter((c) => covers(c, week.lastDay));
    if (basis.overtimePercent === null || paidBy.length !== 1) { unpaidOvertime += over; continue; }
    const sum = extraHours.get(paidBy[0]) ?? { minutes: 0, weighted: 0n };
    extraHours.set(paidBy[0], { minutes: sum.minutes + over, weighted: sum.weighted + big(over) * big(rateAt(paidBy[0], week.lastDay)) });
  }
  for (const [c, { minutes, weighted }] of extraHours) {
    const key = `overtime-${c.id}`;
    push({
      key, kind: 'overtime', ...(c.label ? { label: c.label } : {}), minutes, percent: basis.overtimePercent!,
      proposed: divideRound(weighted * big(basis.overtimePercent! * 100), 60n * 10_000n),
    }, inputs.get(key));
  }
  if (unpaidOvertime > 0) alerts.push({ code: 'overtime', count: unpaidOvertime });

  for (const [key, input] of inputs) {
    if (!key.startsWith('extra-') || input.kind === undefined || input.amount === undefined) continue;
    const amount = DEDUCTED.includes(input.kind) ? -input.amount : input.amount;
    lines.push({ key, kind: input.kind, label: input.label, amount, proposed: null, overridden: false });
  }
  if (missing) alerts.push({ code: 'quantity_missing' });

  // En dernier : une cotisation se calcule sur les lignes telles que l'entreprise les a décidées.
  const earned = [...lines];
  for (const rule of basis.contributions ?? []) {
    const base = contributionBase(rule, earned);
    for (const [kind, key, share] of [['contribution', `contrib-${rule.id}`, rule.employee], ['employer_contribution', `employer-${rule.id}`, rule.employer]] as const) {
      const input = inputs.get(key);
      if (share === null || (base <= 0 && !input)) continue;
      const due = base <= 0 ? 0 : rule.mode === 'fixed' ? share : divideRound(big(base) * big(share), 100_000n);
      push({ key, kind, label: rule.name, ...(rule.mode === 'percent' ? { percent: share / 1000, base } : {}), proposed: kind === 'contribution' && due !== 0 ? -due : due }, input);
    }
  }
  return { lines, alerts };
}

/** Rémunérations des types choisis, absences et heures supplémentaires comprises, primes si demandé ; ni frais, ni avance, ni retenue, ni régularisation. */
function contributionBase(rule: ContributionRule, lines: readonly PayLine[]): number {
  const counted = (l: PayLine): boolean => {
    switch (l.kind) {
      case 'compensation': return rule.types.includes(l.type!);
      case 'unpaid_absence': return rule.types.includes('monthly_salary');
      case 'overtime': return rule.types.includes('hourly');
      case 'bonus': return rule.bonuses;
      default: return false;
    }
  };
  // Une prime seule (bénévole, type non concerné) ne crée pas de cotisation.
  if (!lines.some((l) => l.kind === 'compensation' && counted(l))) return 0;
  const base = Math.max(lines.filter(counted).reduce((sum, l) => sum + (l.amount ?? 0), 0), 0);
  return rule.ceiling === null ? base : Math.min(base, rule.ceiling);
}

/** Ce que reçoit la personne. */
const sumOf = (lines: readonly PayLine[]) => lines.reduce((sum, l) => sum + (l.kind === EMPLOYER_KIND ? 0 : l.amount ?? 0), 0);
export interface Contributions { employee: number; employer: number }
/** Cotisations d'une paie, positives : ce que l'entreprise doit reverser. */
export function contributionsOf(lines: readonly PayLine[]): Contributions {
  const of = (kind: LineKind) => lines.reduce((sum, l) => sum + (l.kind === kind ? Math.abs(l.amount ?? 0) : 0), 0);
  return { employee: of('contribution'), employer: of(EMPLOYER_KIND) };
}
export interface Gap extends Contributions { amount: number }
export const noGap = (g: Gap): boolean => g.amount === 0 && g.employee === 0 && g.employer === 0;

/**
 * Écart d'un mois validé : ce que donnerait le calcul aujourd'hui, avec les règles d'alors, moins ce qui a été validé
 * et ce qui a déjà été régularisé sur d'autres mois.
 */
export function gapOf(
  frozen: FrozenPay, p: PersonSources, inputs: ReadonlyMap<string, PayInput>, others: readonly FrozenPay[], paidElsewhere: (key: string) => number,
): Gap {
  const now = computeLines(frozen.month, p, frozen.basis, inputs, paidElsewhere).lines;
  const then = frozen.lines.filter((l) => l.kind !== 'adjustment');
  const done = others.flatMap((f) => f.lines).filter((l) => l.month === frozen.month && l.kind === 'adjustment');
  const settled = (part: 'covers' | 'employee' | 'employer') => done.reduce((sum, l) => sum + (l[part] ?? 0), 0);
  const [owed, held] = [contributionsOf(now), contributionsOf(then)];
  return {
    amount: sumOf(now) - sumOf(then) - settled('covers'),
    employee: owed.employee - held.employee - settled('employee'), employer: owed.employer - held.employer - settled('employer'),
  };
}

/** Paie complète d'un mois non validé. `gaps` : écarts des mois validés précédents. */
export function computePay(
  month: string, p: PersonSources, basis: PayBasis, inputs: ReadonlyMap<string, PayInput>,
  paidElsewhere: (key: string) => number, gaps: readonly (Gap & { month: string })[],
): PayComputation {
  const { lines, alerts } = computeLines(month, p, basis, inputs, paidElsewhere);
  for (const gap of gaps) {
    if (noGap(gap)) continue;
    const key = `adjust-${gap.month}`;
    const input = inputs.get(key);
    lines.push({
      key, kind: 'adjustment', month: gap.month, amount: input ? 0 : gap.amount, proposed: gap.amount, covers: gap.amount,
      ...(gap.employee === 0 ? {} : { employee: gap.employee }), ...(gap.employer === 0 ? {} : { employer: gap.employer }),
      overridden: input !== undefined, ...(input?.reason ? { reason: input.reason } : {}),
    });
  }
  const total = sumOf(lines);
  if (total < 0) alerts.push({ code: 'negative_total' });
  return { lines, total, alerts };
}
