import type { Cell } from '../common/csv';
import type { DocumentLang } from './dto/payout.dto';
import type { PayLine } from './pay-engine';
import { displayDate, LABELS } from './pay-labels';
import type { Payout } from './payouts';

export interface ExportPerson { firstName: string; lastName: string; number: string | null }

/** Une ligne par élément de paie. Aucun total : la somme des colonnes suffit, sans double compte. */
export function payRows(month: string, pays: readonly { person: ExportPerson; lines: readonly PayLine[] }[], currency: string, money: (minor: number) => string, lang: DocumentLang): Cell[][] {
  const t = LABELS[lang];
  const number = (minor: number | undefined): Cell => (minor === undefined ? null : { number: money(minor) });
  return [t.csv.pays, ...pays.flatMap(({ person, lines }) => lines.filter((l) => l.amount || l.employer).map((l): Cell[] => {
    const employer = l.kind === 'employer_contribution';
    const label = l.label ?? (l.month ? displayDate(l.month, lang) : l.type ? t.types[l.type] : t.kinds[l.kind]);
    return [month, person.number, person.lastName, person.firstName, t.kinds[l.kind], label, number(l.base), l.base !== undefined && l.percent !== undefined ? { number: String(l.percent) } : null,
      employer ? null : number(l.amount ?? 0), employer ? number(l.amount ?? 0) : l.employer ? number(l.employer) : null, currency];
  }))];
}

/** Une ligne par versement non annulé. */
export function payoutRows(month: string, payouts: readonly (Payout & { person: ExportPerson })[], currency: string, money: (minor: number) => string, lang: DocumentLang): Cell[][] {
  const t = LABELS[lang];
  return [t.csv.payouts, ...payouts.map((p): Cell[] => [month, p.person.number, p.person.lastName, p.person.firstName, p.paidOn, t.methods[p.method], p.reference, { number: money(p.amount) }, currency])];
}
