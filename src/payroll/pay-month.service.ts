import { Injectable } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { sql } from 'kysely';
import { writeAudit } from '../audit/audit';
import type { PermissionCode } from '../auth/permission.guard';
import { assertRecentPassword } from '../auth/recent-password';
import { apiError } from '../common/api-error';
import { fromMinor, toMinor } from '../common/money';
import { DbService, Trx } from '../database/db.service';
import type { RequestContext } from '../database/request-context';
import { notify, readOwn } from '../notifications/notify';
import type { AddPayExtraDto, PayrollSettingsDto, SeenPayDto, SetPayLineDto } from './dto/pay-month.dto';
import { BLOCKING, contributionsOf, monthEnd, monthStart, PayAlert, PayInput, PayLine } from './pay-engine';
import { inputContext, PaySources, PersonPay, sheetContext, totalContext } from './pay-sources';
import { Payout, PaymentStatus, PayoutMethod, PayoutStore, settle } from './payouts';
import { PayrollCrypto } from './payroll-crypto';
import { Company, Meta, minorOf, money, PayrollScope } from './payroll-scope';
import { loadPayrollSettings, PayrollSettings, SETTING_KEYS } from './payroll-settings';

/** Lignes ajoutées à la main : au-delà, c'est une erreur ou un abus. */
const MAX_EXTRAS = 50;

export type PayStatus = 'open' | 'prepared' | 'validated';
interface Person { id: string; firstName: string; lastName: string }
/** Ligne telle qu'affichée : montants en texte décimal exact, déductions négatives. */
export type PayLineView = Omit<PayLine, 'amount' | 'proposed' | 'rate' | 'agreed' | 'alreadyPaid' | 'covers' | 'quantity' | 'base' | 'employee' | 'employer'> & {
  amount: string | null; proposed: string | null; rate?: string; agreed?: string; alreadyPaid?: string; quantity?: string; base?: string; employee?: string; employer?: string;
  /** Ce qui peut être saisi : 'dismiss' = écarter la régularisation, 'remove' = supprimer la ligne ajoutée. */
  editable: 'amount' | 'quantity' | 'minutes' | 'dismiss' | 'remove';
};
export interface PayItem {
  employee: Person;
  status: PayStatus;
  /** Préparée, mais une donnée a changé depuis : à préparer de nouveau. */
  outdated: boolean;
  total: string;
  alerts: PayAlert[];
  version: string;
  /** Rien n'empêche de la valider ; false aussi si ce n'est pas à cette personne de le faire. */
  canValidate: boolean;
  isOwn: boolean;
  /** Paie validée : où en est son versement ; null avant validation. */
  payment: PaymentView | null;
  /** Il reste quelque chose à verser, et cette personne peut le noter. */
  canPay: boolean;
}
export interface PaymentView { status: PaymentStatus; paid: string; remaining: string }
export interface OwnPayoutView { paidOn: string; amount: string; method: PayoutMethod; reference: string | null }
export interface PayoutView extends OwnPayoutView {
  id: string;
  by: string | null;
  at: Date;
  cancelled: { reason: string; by: string | null; at: Date } | null;
  canCancel: boolean;
}
export interface PayMonth {
  month: string;
  currency: string;
  warnings: ('month_not_ended' | 'hours_not_closed')[]; // conseils, sans blocage
  fourEyes: boolean;
  total: string; // paies calculées, validées ou non
  /** Paies validées : versé, et reste à verser. */
  paid: string;
  remaining: string;
  items: PayItem[];
  /** Cotisations à reverser par l'entreprise. id null : régularisations de mois validés. */
  contributions: ContributionTotal[];
  /** Personnes sans rien à payer : bénévoles, sans rémunération, forfait sans versement. */
  others: Person[];
}
export interface ContributionTotal { id: string | null; name: string | null; employee: string; employer: string }
export interface PaySheet extends PayItem {
  month: string;
  currency: string;
  /** Cotisations à la charge de l'entreprise, hors total ; null : aucune. */
  employerTotal: string | null;
  canEdit: boolean;
  lines: PayLineView[];
  /** Paie validée : écart apparu depuis, proposé sur un mois suivant. */
  gap: string | null;
  preparedBy: string | null;
  preparedAt: Date | null;
  validatedBy: string | null;
  validatedAt: Date | null;
  /** Du plus ancien au plus récent, annulés compris. */
  payouts: PayoutView[];
}
export interface OwnPay { month: string; currency: string; total: string; validatedAt: Date | null; payment: PaymentView | null; payouts: OwnPayoutView[]; lines: OwnPayLine[] }
type OwnPayLine = Pick<PayLineView, 'key' | 'kind' | 'type' | 'label' | 'amount' | 'rate' | 'minutes' | 'quantity' | 'days' | 'ofDays' | 'percent' | 'base' | 'month'>;

@Injectable()
export class PayMonthService {
  constructor(
    private readonly db: DbService, private readonly crypto: PayrollCrypto, private readonly sources: PaySources, private readonly scope: PayrollScope, private readonly payouts: PayoutStore,
  ) {}

  // ------------------------------------------------------------------ préparer
  /** Montants compris : chaque consultation est journalisée. */
  month(ctx: RequestContext, month: string, meta: Meta): Promise<PayMonth> {
    return this.scope.run(ctx, 'payroll.estimate.view', month, async (trx, company) => {
      await writeAudit(trx, ctx, { action: 'payroll.month.view', resourceType: 'pay_period', ...meta, details: { month } });
      return this.monthView(trx, ctx, month, company);
    });
  }

  sheet(ctx: RequestContext, month: string, employeeId: string, meta: Meta): Promise<PaySheet> {
    return this.scope.run(ctx, 'payroll.estimate.view', month, async (trx, company) => {
      const sheet = await this.sheetView(trx, ctx, month, employeeId, company);
      await writeAudit(trx, ctx, { action: 'payroll.sheet.view', resourceType: 'employee', resourceId: employeeId, ...meta, details: { month } });
      return sheet;
    });
  }

  /** Remplace la valeur d'une ligne calculée, ou saisit une quantité. */
  setLine(ctx: RequestContext, month: string, employeeId: string, key: string, dto: SetPayLineDto, meta: Meta): Promise<PaySheet> {
    return this.edit(ctx, month, employeeId, meta, async (company, pay) => {
      const line = pay.lines.find((l) => l.key === key);
      if (!line) throw apiError.resourceNotFound();
      const field = editableField(line);
      const wanted = field === 'dismiss' ? 'amount' : field;
      const given = (['amount', 'quantity', 'minutes'] as const).filter((f) => dto[f] !== undefined);
      if (given.length !== 1 || given[0] !== wanted) throw apiError.invalidField(given.find((f) => f !== wanted) ?? String(wanted), 'expectedField');
      const input: PayInput = {
        ...(dto.amount !== undefined ? { amount: minorOf(dto.amount, company) } : {}),
        ...(dto.quantity !== undefined ? { quantity: toMinor(dto.quantity, 2)! } : {}),
        ...(dto.minutes !== undefined ? { minutes: dto.minutes } : {}),
        ...(dto.reason ? { reason: dto.reason } : {}),
      };
      // Une régularisation se règle telle quelle ou s'écarte ; un autre montant s'ajoute comme prime ou retenue.
      if (field === 'dismiss' && input.amount !== 0) throw apiError.invalidField('amount', 'zeroOnly');
      return { key, input };
    });
  }

  /** Revient à la valeur proposée, ou retire une ligne ajoutée. */
  clearLine(ctx: RequestContext, month: string, employeeId: string, key: string, meta: Meta): Promise<PaySheet> {
    return this.edit(ctx, month, employeeId, meta, async (_company, pay, held) => {
      if (!held.has(key)) throw apiError.resourceNotFound();
      return { key, input: null };
    });
  }

  addExtra(ctx: RequestContext, month: string, employeeId: string, dto: AddPayExtraDto, meta: Meta): Promise<PaySheet> {
    return this.edit(ctx, month, employeeId, meta, async (company, pay) => {
      const amount = minorOf(dto.amount, company);
      if (amount === 0) throw apiError.invalidField('amount', 'min');
      if (pay.lines.filter((l) => l.key.startsWith('extra-')).length >= MAX_EXTRAS) throw apiError.conflict('too_many_lines', 'Trop de lignes ajoutées ce mois-ci.');
      return { key: `extra-${randomUUID()}`, input: { kind: dto.kind, label: dto.label, amount } };
    });
  }

  // ------------------------------------------------------------------ valider
  /** Signale que ces paies sont prêtes. Obligatoire seulement avec la double validation. */
  prepare(ctx: RequestContext, month: string, seen: SeenPayDto[], meta: Meta): Promise<PayMonth> {
    return this.decide(ctx, 'compensation.configure', month, seen, meta, async (trx, company, settings, pays, periodId) => {
      for (const pay of pays) await this.store(trx, ctx, month, periodId, pay, company, false);
      await writeAudit(trx, ctx, { action: 'payroll.month.prepared', resourceType: 'pay_period', resourceId: periodId, ...meta, details: { month, employees: pays.length } });
      await notify(trx, { to: { holdersOf: 'payroll.validate' }, kind: 'pay.prepared', data: { month }, group: month });
    });
  }

  /** Fige ces paies : tout ou rien, et seulement si elles sont encore telles qu'affichées. */
  validate(ctx: RequestContext, month: string, seen: SeenPayDto[], meta: Meta): Promise<PayMonth> {
    return this.decide(ctx, 'payroll.validate', month, seen, meta, async (trx, company, settings, pays, periodId) => {
      await assertRecentPassword(trx, ctx);
      const { rows: [actor] } = await sql<{ owner: boolean }>`select iam.is_owner(${ctx.membershipId}) as owner`.execute(trx);
      for (const pay of pays) {
        if (pay.person.membershipId === ctx.membershipId && !actor.owner) throw apiError.ownPay();
        if (settings.fourEyes) {
          if (pay.stored?.status !== 'prepared' || this.storedVersion(pay) !== pay.version) throw apiError.conflict('pay_not_prepared', 'Cette paie doit d\'abord être préparée.');
          if (pay.stored.preparedByMembershipId === ctx.membershipId) throw apiError.secondPersonRequired();
        }
        await this.store(trx, ctx, month, periodId, pay, company, true, settings.fourEyes);
        await writeAudit(trx, ctx, { action: 'payroll.validated', resourceType: 'employee', resourceId: pay.person.id, ...meta, details: { month } });
        await notify(trx, { to: { employee: pay.person.id }, kind: 'pay.validated', data: { month } });
      }
      await readOwn(trx, ['pay.prepared'], { group: month });
    });
  }

  // ------------------------------------------------------------------ réglages
  settings(ctx: RequestContext): Promise<PayrollSettings> {
    return this.db.withContext(ctx, (trx) => loadPayrollSettings(trx));
  }

  async updateSettings(ctx: RequestContext, dto: PayrollSettingsDto, meta: Meta): Promise<PayrollSettings> {
    return this.db.withContext(ctx, async (trx) => {
      await this.scope.assertCompanyWide(trx, ctx, 'payroll.validate');
      const { rows: [actor] } = await sql<{ owner: boolean }>`select iam.is_owner(${ctx.membershipId}) as owner`.execute(trx);
      // Celui que la double validation contrôle ne peut pas la désactiver.
      if (dto.fourEyes !== undefined && !actor.owner) throw apiError.permissionDenied();
      const changed = (Object.keys(SETTING_KEYS) as (keyof PayrollSettings)[]).filter((k) => dto[k] !== undefined);
      for (const name of changed) {
        await sql`insert into platform.company_setting (company_id, key, value, updated_by) values (${ctx.companyId}, ${SETTING_KEYS[name]}, ${JSON.stringify(dto[name])}::jsonb, ${ctx.userId})
                  on conflict (company_id, key) do update set value = excluded.value, updated_by = excluded.updated_by, updated_at = now()`.execute(trx);
      }
      if (changed.length > 0) {
        await writeAudit(trx, ctx, { action: 'payroll.settings.changed', resourceType: 'company', resourceId: ctx.companyId, ...meta,
          details: Object.fromEntries(changed.map((k) => [k, dto[k] ?? null])) });
      }
      return loadPayrollSettings(trx);
    });
  }

  // ------------------------------------------------------------------ sa propre paie
  /** Ses paies validées, les plus récentes d'abord ; l'estimation du mois en cours seulement si l'entreprise l'autorise. */
  own(ctx: RequestContext, meta: Meta): Promise<{ items: Omit<OwnPay, 'lines' | 'payouts'>[]; estimate: OwnPay | null }> {
    return this.scope.ownRun(ctx, async (trx, employeeId, company) => {
      const { rows } = await this.db.asPayroll(trx, () => sql<{ month: string; data: Buffer; keyId: string; currency: string; validatedAt: Date }>`
        select to_char(lower(p.period), 'YYYY-MM') as month, o.amount_enc as data, o.key_id as "keyId", o.currency, o.validated_at as "validatedAt"
        from payroll.payment_obligation o join payroll.pay_period p on p.id = o.pay_period_id
        where o.employee_id = ${employeeId} and o.validation_status = 'validated' order by p.period desc`.execute(trx));
      const payouts = await this.payouts.load(trx, ctx, null, employeeId);
      const items = rows.map((r) => {
        const { total } = this.crypto.decrypt<{ total: number }>(r.data, r.keyId, totalContext(ctx, r.month, employeeId));
        return { month: r.month, currency: r.currency, validatedAt: r.validatedAt, total: money(total, company)!, payment: paymentView(total, payouts.filter((p) => p.month === r.month), company) };
      });
      const settings = await loadPayrollSettings(trx);
      let estimate: OwnPay | null = null;
      if (settings.employeeSeesEstimate && !items.some((i) => i.month === company.currentMonth)) {
        const [pay] = await this.sources.load(trx, ctx, company.currentMonth, settings, employeeId);
        const incomplete = pay?.lines.some((l) => l.amount === null) ?? true;
        if (pay && !pay.empty && !incomplete) estimate = this.ownView(company.currentMonth, pay, [], company);
      }
      await writeAudit(trx, ctx, { action: 'payroll.own.view', resourceType: 'employee', resourceId: employeeId, ...meta });
      return { items, estimate };
    });
  }

  ownMonth(ctx: RequestContext, month: string, meta: Meta): Promise<OwnPay> {
    return this.scope.ownRun(ctx, async (trx, employeeId, company) => {
      const [pay] = await this.sources.load(trx, ctx, month, await loadPayrollSettings(trx), employeeId);
      if (pay?.stored?.status !== 'validated') throw apiError.resourceNotFound();
      await writeAudit(trx, ctx, { action: 'payroll.own.view', resourceType: 'employee', resourceId: employeeId, ...meta, details: { month } });
      return this.ownView(month, pay, await this.payouts.load(trx, ctx, month, employeeId), company);
    });
  }

  /** Toutes ses paies validées, de la plus récente à la plus ancienne, pour l'export de ses données (src/personal-data). */
  async ownHistory(trx: Trx, ctx: RequestContext, employeeId: string): Promise<OwnPay[]> {
    const { rows } = await this.db.asPayroll(trx, () => sql<{ month: string }>`
      select to_char(lower(p.period), 'YYYY-MM') as month from payroll.payment_obligation o join payroll.pay_period p on p.id = o.pay_period_id
      where o.employee_id = ${employeeId} and o.validation_status = 'validated' order by p.period desc`.execute(trx));
    if (rows.length === 0) return [];
    const company = await this.scope.company(trx, ctx);
    const settings = await loadPayrollSettings(trx);
    const payouts = await this.payouts.load(trx, ctx, null, employeeId);
    const pays: OwnPay[] = [];
    for (const { month } of rows) {
      const [pay] = await this.sources.load(trx, ctx, month, settings, employeeId);
      if (pay) pays.push(this.ownView(month, pay, payouts.filter((p) => p.month === month), company));
    }
    return pays;
  }

  // ------------------------------------------------------------------ interne
  /** Une saisie du mois : sous verrou, sur une paie non validée, avec son effet recalculé en retour. */
  private edit(
    ctx: RequestContext, month: string, employeeId: string, meta: Meta,
    decideInput: (company: Company, pay: PersonPay, held: ReadonlySet<string>) => Promise<{ key: string; input: PayInput | null }>,
  ): Promise<PaySheet> {
    return this.scope.run(ctx, 'compensation.configure', month, async (trx, company) => {
      const periodId = await this.period(trx, ctx, month);
      const pay = await this.one(trx, ctx, month, employeeId);
      if (pay.stored?.status === 'validated') throw apiError.payValidated();
      const { rows: current } = await this.db.asPayroll(trx, () => sql<{ key: string; no: number; filled: boolean }>`
        select distinct on (line_key) line_key as key, version_no as no, data_enc is not null as filled from payroll.pay_input
        where pay_period_id = ${periodId} and employee_id = ${employeeId} order by line_key, version_no desc`.execute(trx));
      const { key, input } = await decideInput(company, pay, new Set(current.filter((c) => c.filled).map((c) => c.key)));
      const no = (current.find((c) => c.key === key)?.no ?? 0) + 1;
      const box = input && this.crypto.encrypt(input, inputContext(ctx, month, employeeId, key, no));
      await this.db.asPayroll(trx, () => sql`
        insert into payroll.pay_input (company_id, pay_period_id, employee_id, line_key, version_no, data_enc, key_id, created_by_membership_id)
        values (${ctx.companyId}, ${periodId}, ${employeeId}, ${key}, ${no}, ${box?.data ?? null}, ${box?.keyId ?? null}, ${ctx.membershipId})`.execute(trx));
      await writeAudit(trx, ctx, { action: 'payroll.line.changed', resourceType: 'employee', resourceId: employeeId, ...meta,
        details: { month, line: key, kind: input?.kind ?? null, removed: input === null } });
      return this.sheetView(trx, ctx, month, employeeId, company);
    });
  }

  private decide(
    ctx: RequestContext, permission: PermissionCode, month: string, seen: SeenPayDto[], meta: Meta,
    action: (trx: Trx, company: Company, settings: PayrollSettings, pays: PersonPay[], periodId: string) => Promise<void>,
  ): Promise<PayMonth> {
    return this.scope.run(ctx, permission, month, async (trx, company) => {
      const periodId = await this.period(trx, ctx, month);
      const settings = await loadPayrollSettings(trx);
      const all = await this.sources.load(trx, ctx, month, settings);
      const pays = seen.map(({ employeeId, version }) => {
        const pay = all.find((p) => p.person.id === employeeId);
        if (!pay) throw apiError.employeeNotFound();
        if (pay.stored?.status === 'validated') throw apiError.payValidated();
        if (pay.version !== version) throw apiError.conflict('pay_changed', 'Cette paie a changé depuis son affichage : relisez-la.');
        if (pay.empty || isBlocked(pay)) throw apiError.conflict('pay_incomplete', 'Il reste des éléments à compléter.');
        return pay;
      });
      await action(trx, company, settings, pays, periodId);
      return this.monthView(trx, ctx, month, company);
    });
  }

  /** Prend le verrou de la paie, puis ouvre le mois au besoin. */
  private async period(trx: Trx, ctx: RequestContext, month: string): Promise<string> {
    return this.db.asPayroll(trx, async () => {
      await sql`select payroll.lock_payroll(${ctx.companyId})`.execute(trx);
      const range = sql`daterange(${monthStart(month)}::date, ${monthEnd(month)}::date + 1)`;
      await sql`insert into payroll.pay_period (company_id, label, period) values (${ctx.companyId}, ${month}, ${range}) on conflict (company_id, period) do nothing`.execute(trx);
      const { rows } = await sql<{ id: string }>`select id from payroll.pay_period where period = ${range}`.execute(trx);
      return rows[0].id;
    });
  }

  private async store(trx: Trx, ctx: RequestContext, month: string, periodId: string, pay: PersonPay, company: Company, validated: boolean, keepPrepared = false): Promise<void> {
    const employeeId = pay.person.id;
    const { data: detail, keyId } = this.crypto.encrypt({ lines: pay.lines, total: pay.total, basis: pay.basis }, sheetContext(ctx, month, employeeId));
    const { data: total } = this.crypto.encrypt({ total: pay.total }, totalContext(ctx, month, employeeId));
    const by = validated ? ctx.membershipId : null;
    const status = sql`(select id from payroll.payment_status_definition where company_id = ${ctx.companyId} and code = ${validated ? settle(pay.total, []).status : 'not_due'})`;
    const decision = sql`status_definition_id = ${status}, validation_status = ${validated ? 'validated' : 'draft'},
      validated_by_membership_id = ${by}, validated_at = ${validated ? sql`now()` : null}`;
    await this.db.asPayroll(trx, async () => {
      if (pay.stored && keepPrepared) { // double validation : le contenu préparé est repris tel quel
        await sql`update payroll.payment_obligation set ${decision} where pay_period_id = ${periodId} and employee_id = ${employeeId}`.execute(trx);
      } else if (pay.stored) {
        await sql`update payroll.payment_obligation set amount_enc = ${total}, detail_enc = ${detail}, key_id = ${keyId},
                    prepared_by_membership_id = ${ctx.membershipId}, prepared_at = now(), ${decision}
                  where pay_period_id = ${periodId} and employee_id = ${employeeId}`.execute(trx);
      } else {
        await sql`insert into payroll.payment_obligation (company_id, employee_id, pay_period_id, amount_enc, detail_enc, key_id, currency, prepared_by_membership_id, prepared_at,
                    status_definition_id, validation_status, validated_by_membership_id, validated_at)
                  values (${ctx.companyId}, ${employeeId}, ${periodId}, ${total}, ${detail}, ${keyId}, ${company.currency}, ${ctx.membershipId}, now(),
                    ${status}, ${validated ? 'validated' : 'draft'}, ${by}, ${validated ? sql`now()` : null})`.execute(trx);
      }
    });
  }

  private async one(trx: Trx, ctx: RequestContext, month: string, employeeId: string): Promise<PersonPay> {
    const [pay] = await this.sources.load(trx, ctx, month, await loadPayrollSettings(trx), employeeId);
    if (!pay) throw apiError.employeeNotFound();
    return pay;
  }

  // ------------------------------------------------------------------ présentation
  private storedVersion(pay: PersonPay): string | null {
    return pay.stored && this.sources.version(pay.stored.lines, pay.stored.total);
  }

  private async actor(trx: Trx, ctx: RequestContext): Promise<Actor> {
    const { rows } = await sql<Actor>`
      select iam.is_owner(${ctx.membershipId}) as owner, iam.can_company(${ctx.membershipId}, 'payroll.validate') as validate,
             iam.can_company(${ctx.membershipId}, 'compensation.configure') as configure,
             iam.can_company(${ctx.membershipId}, 'payments.track.update') as track`.execute(trx);
    return rows[0];
  }

  private item(ctx: RequestContext, pay: PersonPay, settings: PayrollSettings, actor: Actor, payouts: readonly Payout[], company: Company): PayItem {
    const status: PayStatus = pay.stored?.status ?? 'open';
    const outdated = status === 'prepared' && this.storedVersion(pay) !== pay.version;
    const isOwn = pay.person.membershipId === ctx.membershipId;
    const ready = !settings.fourEyes || (status === 'prepared' && !outdated && pay.stored!.preparedByMembershipId !== ctx.membershipId);
    const { id, firstName, lastName } = pay.person;
    const payment = status === 'validated' ? settle(pay.total, payouts) : null;
    return {
      employee: { id, firstName, lastName }, status, outdated, total: money(pay.total, company)!, alerts: pay.alerts, version: pay.version, isOwn,
      canValidate: actor.validate && status !== 'validated' && !pay.empty && !isBlocked(pay) && (!isOwn || actor.owner) && ready,
      payment: payment && paymentView(pay.total, payouts, company), canPay: payment !== null && payment.remaining > 0 && mayTrack(actor, isOwn),
    };
  }

  async monthView(trx: Trx, ctx: RequestContext, month: string, company: Company): Promise<PayMonth> {
    const settings = await loadPayrollSettings(trx);
    const pays = await this.sources.load(trx, ctx, month, settings);
    const actor = await this.actor(trx, ctx);
    const { rows: [state] } = await sql<{ closed: boolean }>`
      select exists (select 1 from worktime.time_period p where p.status = 'closed' and p.period @> ${monthStart(month)}::date) as closed`.execute(trx);
    const shown = pays.filter((p) => !p.empty);
    const payouts = await this.payouts.load(trx, ctx, month);
    const of = (p: PersonPay) => payouts.filter((x) => x.employeeId === p.person.id);
    const settled = shown.filter((p) => p.stored?.status === 'validated').map((p) => settle(p.total, of(p)));
    const warnings: PayMonth['warnings'] = [];
    if (month === company.currentMonth) warnings.push('month_not_ended');
    else if (!state.closed && shown.some((p) => p.hasHourly)) warnings.push('hours_not_closed');
    return {
      month, currency: company.currency, warnings, fourEyes: settings.fourEyes,
      total: money(shown.reduce((sum, p) => sum + p.total, 0), company)!,
      paid: money(settled.reduce((sum, x) => sum + x.paid, 0), company)!, remaining: money(settled.reduce((sum, x) => sum + x.remaining, 0), company)!,
      items: shown.map((p) => this.item(ctx, p, settings, actor, of(p), company)),
      contributions: contributionTotals(shown.flatMap((p) => p.lines), company),
      others: pays.filter((p) => p.empty).map(({ person: { id, firstName, lastName } }) => ({ id, firstName, lastName })),
    };
  }

  async sheetView(trx: Trx, ctx: RequestContext, month: string, employeeId: string, company: Company): Promise<PaySheet> {
    const settings = await loadPayrollSettings(trx);
    const [pay] = await this.sources.load(trx, ctx, month, settings, employeeId);
    if (!pay) throw apiError.employeeNotFound();
    const actor = await this.actor(trx, ctx);
    const payouts = await this.payouts.load(trx, ctx, month, employeeId);
    const item = this.item(ctx, pay, settings, actor, payouts, company);
    return {
      ...item, month, currency: company.currency,
      canEdit: actor.configure && item.status !== 'validated' && (!item.isOwn || actor.owner),
      lines: pay.lines.map((l) => lineView(l, company)),
      employerTotal: pay.lines.some((l) => l.kind === 'employer_contribution') ? money(contributionsOf(pay.lines).employer, company) : null,
      gap: pay.gap.amount === 0 ? null : money(pay.gap.amount, company),
      preparedBy: pay.stored?.preparedBy ?? null, preparedAt: pay.stored?.preparedAt ?? null,
      validatedBy: pay.stored?.validatedBy ?? null, validatedAt: pay.stored?.validatedAt ?? null,
      payouts: payouts.map((p) => ({
        id: p.id, ...ownPayout(p, company), by: p.by, at: p.at, cancelled: p.cancelled, canCancel: p.cancelled === null && mayTrack(actor, item.isOwn),
      })),
    };
  }

  /** Ni motif interne, ni valeur proposée, ni alerte, ni part de l'entreprise. */
  ownView(month: string, pay: PersonPay, payouts: readonly Payout[], company: Company): OwnPay {
    return {
      month, currency: company.currency, total: money(pay.total, company)!, validatedAt: pay.stored?.validatedAt ?? null,
      payment: pay.stored?.status === 'validated' ? paymentView(pay.total, payouts, company) : null,
      payouts: payouts.filter((p) => !p.cancelled).map((p) => ownPayout(p, company)),
      lines: pay.lines.filter((l) => l.amount !== 0 && l.kind !== 'employer_contribution').map((l) => {
        const { key, kind, type, label, amount, rate, minutes, quantity, days, ofDays, percent, base, month: of } = lineView(l, company);
        // Une ligne remplacée ne se retrouve pas à partir de ses données : seul le montant est montré.
        return l.overridden && editableField(l) === 'amount' ? { key, kind, type, label, amount } : { key, kind, type, label, amount, rate, minutes, quantity, days, ofDays, percent, base, month: of };
      }),
    };
  }
}

interface Actor { owner: boolean; validate: boolean; configure: boolean; track: boolean }
/** Nul ne note le versement de sa propre paie, sauf le propriétaire. */
const mayTrack = (actor: Actor, isOwn: boolean) => actor.track && (!isOwn || actor.owner);
const ownPayout = (p: Payout, company: Company): OwnPayoutView => ({ paidOn: p.paidOn, amount: money(p.amount, company)!, method: p.method, reference: p.reference });
function paymentView(total: number, payouts: readonly Payout[], company: Company): PaymentView {
  const { status, paid, remaining } = settle(total, payouts);
  return { status, paid: money(paid, company)!, remaining: money(remaining, company)! };
}

const isBlocked = (pay: PersonPay) => pay.alerts.some((a) => BLOCKING.includes(a.code));

/** Par cotisation, puis les régularisations retenues. */
function contributionTotals(lines: readonly PayLine[], company: Company): ContributionTotal[] {
  const totals = new Map<string | null, { name: string | null; employee: number; employer: number }>();
  const add = (id: string | null, name: string | null, employee: number, employer: number) => {
    const t = totals.get(id) ?? { name, employee: 0, employer: 0 };
    totals.set(id, { name: t.name, employee: t.employee + employee, employer: t.employer + employer });
  };
  for (const l of lines) {
    if (l.kind === 'contribution') add(l.key.slice('contrib-'.length), l.label ?? null, -(l.amount ?? 0), 0);
    else if (l.kind === 'employer_contribution') add(l.key.slice('employer-'.length), l.label ?? null, 0, l.amount ?? 0);
  }
  for (const l of lines) if (l.kind === 'adjustment' && !l.overridden && (l.employee || l.employer)) add(null, null, l.employee ?? 0, l.employer ?? 0);
  return [...totals].map(([id, t]) => ({ id, name: t.name, employee: money(t.employee, company)!, employer: money(t.employer, company)! }));
}

function editableField(l: PayLine): PayLineView['editable'] {
  if (l.key.startsWith('extra-')) return 'remove';
  if (l.kind === 'adjustment') return 'dismiss';
  if (l.type === 'hourly') return 'minutes';
  return l.type === 'daily' || l.type === 'per_mission' ? 'quantity' : 'amount';
}

function lineView(l: PayLine, company: Company): PayLineView {
  const { amount, proposed, rate, agreed, alreadyPaid, covers: _covers, quantity, base, employee, employer, ...rest } = l;
  return {
    ...rest, amount: money(amount, company), proposed: money(proposed, company), editable: editableField(l),
    ...(rate === undefined ? {} : { rate: money(rate, company)! }), ...(agreed === undefined ? {} : { agreed: money(agreed, company)! }),
    ...(base === undefined ? {} : { base: money(base, company)! }), ...(employee === undefined ? {} : { employee: money(employee, company)! }),
    ...(employer === undefined ? {} : { employer: money(employer, company)! }),
    ...(alreadyPaid === undefined ? {} : { alreadyPaid: money(alreadyPaid, company)! }), ...(quantity === undefined ? {} : { quantity: fromMinor(quantity, 2) }),
  };
}
