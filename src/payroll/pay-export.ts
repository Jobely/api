import type { DocumentLang } from './dto/payout.dto';
import type { PayLine } from './pay-engine';
import { displayDate, LABELS } from './pay-labels';
import type { Payout } from './payouts';

export interface ExportPerson { firstName: string; lastName: string; number: string | null }
type Cell = string | { number: string } | null;

/**
 * CSV lisible par un tableur : séparateur et décimale de la langue, BOM pour les accents.
 * Un texte saisi ne peut pas devenir une formule (« =… ») à l'ouverture ; un montant reste un nombre, même négatif.
 */
export function toCsv(rows: readonly (readonly Cell[])[], lang: DocumentLang): string {
  const [separator, decimal] = lang === 'fr' ? [';', ','] : [',', '.'];
  const cell = (c: Cell): string => {
    if (c === null) return '';
    if (typeof c !== 'string') return c.number.replace('.', decimal);
    const text = c.replace(/[\u0000-\u001f\u007f]+/g, ' ');
    const safe = /^\s*[=+\-@]/.test(text) ? `'${text}` : text;
    return /[";,]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
  };
  return `\ufeff${rows.map((r) => r.map(cell).join(separator)).join('\r\n')}\r\n`;
}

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
