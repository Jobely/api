import { PDF_GREY, PdfReport } from '../common/pdf-report';
import type { DocumentLang } from './dto/payout.dto';
import { displayDate, displayMoney, displayNumber, LABELS } from './pay-labels';
import type { OwnPay } from './pay-month.service';

export interface RecapHeader { company: string; person: string; number: string | null; jobTitle: string | null; validatedOn: string }

const COLUMNS = [0.4, 0.36, 0.24];
const TOTALS = [0.6, 0.4];

/** Récapitulatif remis à la personne : les mêmes lignes que dans « Ma paie », sans la part de l'entreprise ni motif interne. */
export function renderRecap(header: RecapHeader, pay: OwnPay, lang: DocumentLang): Promise<Buffer> {
  const t = LABELS[lang];
  const money = (amount: string) => displayMoney(amount, pay.currency, lang);
  const pdf = new PdfReport({ title: `${t.recap.title} ${pay.month}`, author: header.company });
  pdf.heading(header.company, t.recap.title, displayDate(pay.month, lang));
  const fact = (label: string, value: string | null) => pdf.fact(label, value, lang === 'fr' ? '\u00a0: ' : ': ');
  fact(t.recap.employee, header.person);
  fact(t.recap.job, header.jobTitle);
  fact(t.recap.number, header.number);
  fact(t.recap.validatedOn, displayDate(header.validatedOn, lang));
  pdf.doc.moveDown(1.2);

  pdf.row([t.recap.line, t.recap.detail, t.recap.amount], COLUMNS, { font: 'strong', size: 9, color: PDF_GREY });
  for (const l of pay.lines) pdf.row([lineTitle(l, lang), lineDetail(l, pay.currency, lang), money(l.amount!)], COLUMNS);
  pdf.row([t.recap.total, money(pay.total)], TOTALS, { font: 'strong', size: 12 });

  pdf.section(t.recap.payouts);
  if (pay.payouts.length === 0) pdf.note(t.recap.none);
  for (const p of pay.payouts) pdf.row([displayDate(p.paidOn, lang), [t.methods[p.method], p.reference].filter(Boolean).join(' · '), money(p.amount)], COLUMNS);
  if (pay.payment && pay.payouts.length > 0) {
    pdf.row([t.recap.paid, money(pay.payment.paid)], TOTALS, { font: 'strong' });
    pdf.row([t.recap.remaining, money(pay.payment.remaining)], TOTALS, { font: 'strong' });
  }
  return pdf.finish(t.recap.note, t.recap.page, t.recap.of);
}

type Line = OwnPay['lines'][number];

export function lineTitle(l: Line, lang: DocumentLang): string {
  const t = LABELS[lang];
  if (l.kind === 'adjustment' && l.month) return `${t.recap.adjustment} (${displayDate(l.month, lang)})`;
  if (l.label) return l.kind === 'compensation' ? l.label : `${l.label} (${t.kinds[l.kind].toLowerCase()})`;
  return l.kind === 'compensation' && l.type ? t.types[l.type] : t.kinds[l.kind];
}

export function lineDetail(l: Line, currency: string, lang: DocumentLang): string {
  const t = LABELS[lang];
  const n = (v: number) => displayNumber(v, lang);
  const parts: string[] = [];
  if (l.label && l.kind === 'compensation' && l.type) parts.push(t.types[l.type]);
  if (l.minutes !== undefined) parts.push(t.hours(`${Math.floor(l.minutes / 60)} h ${String(l.minutes % 60).padStart(2, '0')}`));
  else if (l.quantity !== undefined) parts.push((l.type === 'per_mission' ? t.missions : t.days)(n(Number(l.quantity))));
  else if (l.days !== undefined && l.ofDays !== undefined) parts.push(t.share(n(l.days), n(l.ofDays)));
  if (l.base !== undefined && l.percent !== undefined) parts.push(`${n(l.percent)}\u00a0% × ${displayMoney(l.base, currency, lang)}`);
  else {
    if (l.rate !== undefined && l.type !== 'monthly_salary') parts.push(`× ${displayMoney(l.rate, currency, lang)}`);
    if (l.percent !== undefined) parts.push(`+ ${n(l.percent)}\u00a0%`);
  }
  return parts.join(' ');
}
