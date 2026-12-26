import { PDF_GREY, PdfReport } from '../common/pdf-report';
import type { DocumentLang } from '../payroll/dto/payout.dto';
import { displayDate, displayMoney, displayNumber, LABELS } from '../payroll/pay-labels';
import type { OwnPay } from '../payroll/pay-month.service';
import { lineDetail, lineTitle } from '../payroll/pay-recap';
import { EXPORT_LABELS } from './data-export-labels';
import { CORRECTABLE, CorrectableField } from './dto/data-request.dto';

export interface PersonalData {
  company: string;
  today: string;
  account: { email: string; confirmed: boolean; since: string; policy: string | null; terms: string | null };
  person: Record<CorrectableField, string | null> & { leftOn: string | null; department: string | null; groups: string[]; roles: string[] };
  hours: { date: string; start: string; end: string; breakMinutes: number; minutes: number; status: string; cancelled: boolean; categories: string[]; activity: string | null; comment: string | null }[];
  leaves: { start: string; end: string; days: number; status: string; comment: string | null; answer: string | null; type: string }[];
  balances: { type: string; days: number }[];
  movements: { date: string; type: string; days: number; kind: string; reason: string | null }[];
  pays: OwnPay[];
  requests: { date: string; field: CorrectableField | null; value: string | null; message: string | null; answer: string | null; status: string }[];
  devices: { label: string | null; ip: string | null; at: string }[];
  logins: { at: string; kind: string; label: string | null; ip: string | null }[];
  assistant: { at: string; mine: boolean; text: string }[];
}

const lines = (...parts: (string | null | undefined)[]) => parts.filter(Boolean).join('\n');

export function renderExport(data: PersonalData, lang: DocumentLang): Promise<Buffer> {
  const t = EXPORT_LABELS[lang];
  const pay = LABELS[lang];
  const pdf = new PdfReport({ title: t.title, author: data.company });
  const fact = (label: string, value: string | null) => pdf.fact(label, value, t.separator);
  const day = (iso: string) => (lang === 'fr' ? iso.replace(/^(\d{4})-(\d{2})-(\d{2})/, '$3/$2/$1') : iso);
  const days = (n: number) => t.leave.days(displayNumber(n, lang));
  const table = <T>(title: string, columns: string[], shares: number[], rows: T[], none: string, cells: (row: T) => string[], lastRight = false) => {
    pdf.section(title);
    if (rows.length === 0) return pdf.note(none);
    pdf.row(columns, shares, { font: 'strong', size: 8.5, color: PDF_GREY, lastRight });
    for (const r of rows) pdf.row(cells(r), shares, { size: 8.5, lastRight });
  };

  pdf.heading(data.company, t.title, t.generated(displayDate(data.today, lang)));
  pdf.section(t.account.title);
  fact(t.account.email, `${data.account.email} (${data.account.confirmed ? t.account.confirmed : t.account.toConfirm})`);
  fact(t.account.since, displayDate(data.account.since, lang));
  fact(t.account.terms, data.account.terms);
  fact(t.account.policy, data.account.policy);

  pdf.section(t.person.title);
  for (const f of CORRECTABLE) fact(t.person.fields[f], f === 'hiredOn' && data.person.hiredOn ? displayDate(data.person.hiredOn, lang) : data.person[f]);
  fact(t.person.leftOn, data.person.leftOn && displayDate(data.person.leftOn, lang));
  fact(t.person.department, data.person.department);
  fact(t.person.groups, data.person.groups.join(', '));
  fact(t.person.roles, data.person.roles.join(', '));

  table(t.hours.title, t.hours.columns, [0.13, 0.17, 0.42, 0.15, 0.13], data.hours, t.hours.none, (h) => [
    day(h.date), lines(`${h.start} – ${h.end}`, h.breakMinutes > 0 ? t.hours.pause(h.breakMinutes) : null),
    lines(h.categories.join(', '), h.activity, h.comment), h.cancelled ? t.hours.cancelled : t.hours.status[h.status] ?? h.status,
    `${Math.floor(h.minutes / 60)} h ${String(h.minutes % 60).padStart(2, '0')}`], true);

  table(t.leave.title, t.leave.columns, [0.27, 0.43, 0.17, 0.13], data.leaves, t.leave.none, (l) => [
    l.start === l.end ? day(l.start) : `${day(l.start)} – ${day(l.end)}`, lines(l.type, l.comment, l.answer), t.leave.status[l.status] ?? l.status, days(l.days)], true);
  if (data.balances.length > 0) {
    pdf.section(t.leave.balances);
    for (const b of data.balances) fact(b.type, days(b.days));
  }
  if (data.movements.length > 0) {
    table(t.leave.movements, t.leave.movementColumns, [0.17, 0.33, 0.37, 0.13], data.movements, '', (m) => [day(m.date), m.type, lines(t.leave.types[m.kind] ?? m.kind, m.reason), days(m.days)], true);
  }

  if (data.pays.length === 0) { pdf.section(t.pay.title); pdf.note(t.pay.none); }
  for (const p of data.pays) {
    const money = (amount: string) => displayMoney(amount, p.currency, lang);
    pdf.section(`${t.pay.title} · ${displayDate(p.month, lang)}`);
    for (const l of p.lines) pdf.row([lineTitle(l, lang), lineDetail(l, p.currency, lang), money(l.amount!)], [0.4, 0.36, 0.24], { size: 8.5 });
    pdf.row([pay.recap.total, money(p.total)], [0.6, 0.4], { font: 'strong', size: 8.5 });
    for (const o of p.payouts) {
      pdf.row([`${pay.recap.payouts} · ${displayDate(o.paidOn, lang)}`, [pay.methods[o.method], o.reference].filter(Boolean).join(' · '), money(o.amount)], [0.4, 0.36, 0.24], { size: 8.5, color: PDF_GREY });
    }
  }

  table(t.requests.title, t.requests.columns, [0.13, 0.4, 0.32, 0.15], data.requests, t.requests.none, (r) => [
    day(r.date), lines(r.field ? `${t.person.fields[r.field]}${t.separator}${r.value ?? t.requests.erase}` : t.requests.free, r.message), r.answer ?? '', t.requests.status[r.status] ?? r.status]);

  table(t.security.devices, t.security.deviceColumns, [0.4, 0.35, 0.25], data.devices, t.security.none, (d) => [d.label ?? t.security.unknown, d.ip ?? '', day(d.at)]);
  table(t.security.logins, t.security.loginColumns, [0.2, 0.25, 0.3, 0.25], data.logins, t.security.none, (l) => [
    day(l.at), t.security.kinds[l.kind] ?? l.kind, l.label ?? t.security.unknown, l.ip ?? '']);

  if (data.assistant.length > 0) {
    table(t.assistant.title, t.assistant.columns, [0.2, 0.15, 0.65], data.assistant, '', (m) => [day(m.at), m.mine ? t.assistant.me : 'Jobe', m.text]);
  }

  pdf.section(t.more.title);
  pdf.note(t.more.text);
  return pdf.finish(t.footer, t.page, t.of);
}
