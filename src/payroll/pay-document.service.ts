import { Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import { writeAudit } from '../audit/audit';
import { assertRecentPassword } from '../auth/recent-password';
import { apiError } from '../common/api-error';
import { toCsv } from '../common/csv';
import type { DownloadFile } from '../common/download';
import type { Trx } from '../database/db.service';
import type { RequestContext } from '../database/request-context';
import type { DocumentLang, ExportQuery } from './dto/payout.dto';
import { payoutRows, payRows } from './pay-export';
import { LABELS } from './pay-labels';
import { PayMonthService } from './pay-month.service';
import { renderRecap } from './pay-recap';
import { PaySources } from './pay-sources';
import { loadPayrollSettings } from './payroll-settings';
import { Company, Meta, money, PayrollScope } from './payroll-scope';
import { PayoutStore } from './payouts';

/** Documents produits à la demande et jamais conservés : la paie validée reste la seule source. */
@Injectable()
export class PayDocumentService {
  constructor(private readonly scope: PayrollScope, private readonly sources: PaySources, private readonly payouts: PayoutStore, private readonly pays: PayMonthService) {}

  recap(ctx: RequestContext, month: string, employeeId: string, lang: DocumentLang, meta: Meta): Promise<DownloadFile> {
    return this.scope.run(ctx, 'payroll.export', month, (trx, company) => this.recapOf(trx, ctx, month, employeeId, company, lang, meta));
  }

  ownRecap(ctx: RequestContext, month: string, lang: DocumentLang, meta: Meta): Promise<DownloadFile> {
    return this.scope.ownRun(ctx, (trx, employeeId, company) => this.recapOf(trx, ctx, month, employeeId, company, lang, meta));
  }

  /** Toutes les paies validées d'un mois sortent d'un coup : mot de passe confirmé exigé. */
  export(ctx: RequestContext, month: string, { content, lang }: ExportQuery, meta: Meta): Promise<DownloadFile> {
    return this.scope.run(ctx, 'payroll.export', month, async (trx, company) => {
      await assertRecentPassword(trx, ctx);
      const pays = (await this.sources.load(trx, ctx, month, await loadPayrollSettings(trx))).filter((p) => p.stored?.status === 'validated');
      const { rows } = await sql<{ id: string; firstName: string; lastName: string; number: string | null }>`
        select id, first_name as "firstName", last_name as "lastName", employee_number as number from hr.employee where id = any(${pays.map((p) => p.person.id)}::uuid[])`.execute(trx);
      const people = new Map(rows.map((r) => [r.id, r]));
      const text = (minor: number) => money(minor, company)!;
      const table = content === 'pays'
        ? payRows(month, pays.map((p) => ({ person: people.get(p.person.id)!, lines: p.lines })), company.currency, text, lang)
        : payoutRows(month, (await this.payouts.load(trx, ctx, month)).filter((p) => !p.cancelled).map((p) => ({ ...p, person: people.get(p.employeeId)! })), company.currency, text, lang);
      if (table.length === 1) throw apiError.conflict('nothing_to_export', 'Rien à exporter pour ce mois.');
      await writeAudit(trx, ctx, { action: 'payroll.exported', resourceType: 'pay_period', ...meta, details: { month, content, rows: table.length - 1 } });
      return { name: `${LABELS[lang].csv.files[content]}-${month}.csv`, type: 'text/csv; charset=utf-8', content: Buffer.from(toCsv(table, lang)) };
    });
  }

  private async recapOf(trx: Trx, ctx: RequestContext, month: string, employeeId: string, company: Company, lang: DocumentLang, meta: Meta): Promise<DownloadFile> {
    const [pay] = await this.sources.load(trx, ctx, month, await loadPayrollSettings(trx), employeeId);
    if (!pay) throw apiError.employeeNotFound();
    if (pay.stored?.status !== 'validated') throw apiError.payNotValidated();
    const own = this.pays.ownView(month, pay, await this.payouts.load(trx, ctx, month, employeeId), company);
    const { rows: [person] } = await sql<{ number: string | null; jobTitle: string | null; validatedOn: string }>`
      select e.employee_number as number, e.job_title as "jobTitle", to_char(${pay.stored.validatedAt}::timestamptz at time zone app.safe_timezone(c.default_timezone), 'YYYY-MM-DD') as "validatedOn"
      from hr.employee e join platform.company c on c.id = e.company_id where e.id = ${employeeId}`.execute(trx);
    const content = await renderRecap({ company: company.name, person: `${pay.person.firstName} ${pay.person.lastName}`, ...person }, own, lang);
    await writeAudit(trx, ctx, { action: 'payroll.recap.downloaded', resourceType: 'employee', resourceId: employeeId, ...meta, details: { month } });
    return { name: `${LABELS[lang].csv.files.recap}-${month}.pdf`, type: 'application/pdf', content };
  }
}
