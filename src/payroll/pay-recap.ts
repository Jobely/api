import { join } from 'path';
import PDFDocument from 'pdfkit';
import type { DocumentLang } from './dto/payout.dto';
import { displayDate, displayMoney, displayNumber, LABELS } from './pay-labels';
import type { OwnPay } from './pay-month.service';

export interface RecapHeader { company: string; person: string; number: string | null; jobTitle: string | null; validatedOn: string }

const FONTS = join(__dirname, 'fonts');
const MARGIN = 50;
const GREY = '#64748B';
const INK = '#0F172A';
const RULE = '#E2E8F0';

/** Récapitulatif remis à la personne : les mêmes lignes que dans « Ma paie », sans la part de l'entreprise ni motif interne. */
export function renderRecap(header: RecapHeader, pay: OwnPay, lang: DocumentLang): Promise<Buffer> {
  const t = LABELS[lang];
  const money = (amount: string) => displayMoney(amount, pay.currency, lang);
  const doc = new PDFDocument({ size: 'A4', margin: MARGIN, bufferPages: true, info: { Title: `${t.recap.title} ${pay.month}`, Author: header.company, Creator: 'Jobely' } });
  doc.registerFont('text', join(FONTS, 'Inter-Regular.ttf'));
  doc.registerFont('strong', join(FONTS, 'Inter-SemiBold.ttf'));
  const chunks: Buffer[] = [];
  const done = new Promise<Buffer>((resolve, reject) => {
    doc.on('data', (c: Buffer) => chunks.push(c)).on('end', () => resolve(Buffer.concat(chunks))).on('error', reject);
  });

  const width = doc.page.width - 2 * MARGIN;
  const bottom = doc.page.height - MARGIN - 40; // place du pied de page
  const columns = [width * 0.4, width * 0.36, width * 0.24];
  const rule = () => { doc.moveTo(MARGIN, doc.y).lineTo(MARGIN + width, doc.y).lineWidth(0.5).strokeColor(RULE).stroke(); };
  /** Cellules sur une même ligne, chacune revenant à la ligne au besoin ; la dernière à droite. */
  const row = (cells: string[], widths: number[], font: 'text' | 'strong' = 'text', size = 9.5, color = INK) => {
    doc.font(font).fontSize(size);
    const height = Math.max(...cells.map((c, i) => doc.heightOfString(c || ' ', { width: widths[i] - 8 })));
    if (doc.y + height + 12 > bottom) doc.addPage();
    const y = doc.y + 6;
    let x = MARGIN;
    cells.forEach((c, i) => {
      const last = i === cells.length - 1;
      doc.fillColor(color).text(c, x, y, { width: widths[i] - (last ? 0 : 8), align: last ? 'right' : 'left' });
      x += widths[i];
    });
    doc.x = MARGIN;
    doc.y = y + height + 6;
    rule();
  };

  doc.font('strong').fontSize(11).fillColor(INK).text(header.company);
  doc.moveDown(1.2).fontSize(18).text(t.recap.title);
  doc.font('text').fontSize(11).fillColor(GREY).text(displayDate(pay.month, lang)).moveDown(1);
  const fact = (label: string, value: string | null) => {
    if (value) doc.font('text').fontSize(9.5).fillColor(GREY).text(`${label}${lang === 'fr' ? '\u00a0' : ''}: `, { continued: true }).fillColor(INK).text(value);
  };
  fact(t.recap.employee, header.person);
  fact(t.recap.job, header.jobTitle);
  fact(t.recap.number, header.number);
  fact(t.recap.validatedOn, displayDate(header.validatedOn, lang));
  doc.moveDown(1.2);

  row([t.recap.line, t.recap.detail, t.recap.amount], columns, 'strong', 9, GREY);
  for (const l of pay.lines) row([title(l, lang), detail(l, pay.currency, lang), money(l.amount!)], columns);
  row([t.recap.total, money(pay.total)], [width * 0.6, width * 0.4], 'strong', 12);

  doc.moveDown(1.5);
  if (doc.y + 60 > bottom) doc.addPage();
  doc.font('strong').fontSize(12).fillColor(INK).text(t.recap.payouts).moveDown(0.4);
  if (pay.payouts.length === 0) doc.font('text').fontSize(9.5).fillColor(GREY).text(t.recap.none);
  for (const p of pay.payouts) row([displayDate(p.paidOn, lang), [t.methods[p.method], p.reference].filter(Boolean).join(' · '), money(p.amount)], columns);
  if (pay.payment && pay.payouts.length > 0) {
    row([t.recap.paid, money(pay.payment.paid)], [width * 0.6, width * 0.4], 'strong');
    row([t.recap.remaining, money(pay.payment.remaining)], [width * 0.6, width * 0.4], 'strong');
  }

  const { count } = doc.bufferedPageRange();
  for (let i = 0; i < count; i++) {
    doc.switchToPage(i);
    // Sans marge basse le temps du pied de page, sinon pdfkit ouvre une page vide.
    doc.page.margins.bottom = 0;
    doc.font('text').fontSize(8).fillColor(GREY)
      .text(t.recap.note, MARGIN, doc.page.height - MARGIN - 24, { width })
      .text(`${t.recap.page} ${i + 1} ${t.recap.of} ${count}`, MARGIN, doc.page.height - MARGIN, { width, align: 'right', lineBreak: false });
  }
  doc.end();
  return done;
}

type Line = OwnPay['lines'][number];

function title(l: Line, lang: DocumentLang): string {
  const t = LABELS[lang];
  if (l.kind === 'adjustment' && l.month) return `${t.recap.adjustment} (${displayDate(l.month, lang)})`;
  if (l.label) return l.kind === 'compensation' ? l.label : `${l.label} (${t.kinds[l.kind].toLowerCase()})`;
  return l.kind === 'compensation' && l.type ? t.types[l.type] : t.kinds[l.kind];
}

function detail(l: Line, currency: string, lang: DocumentLang): string {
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
