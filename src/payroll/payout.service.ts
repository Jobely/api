import { Injectable } from '@nestjs/common';
import { writeAudit } from '../audit/audit';
import { apiError } from '../common/api-error';
import type { Trx } from '../database/db.service';
import type { RequestContext } from '../database/request-context';
import { notify, dropNotifications } from '../notifications/notify';
import type { AddPayoutsDto } from './dto/payout.dto';
import { monthStart } from './pay-engine';
import { PayMonth, PayMonthService, PaySheet } from './pay-month.service';
import { PaySources, PersonPay } from './pay-sources';
import { loadPayrollSettings } from './payroll-settings';
import { Meta, minorOf, PayrollScope } from './payroll-scope';
import { PayoutStore, settle } from './payouts';

/** L'entreprise note ce qu'elle a payé elle-même. Jobely ne déclenche aucun paiement. */
@Injectable()
export class PayoutService {
  constructor(private readonly scope: PayrollScope, private readonly sources: PaySources, private readonly payouts: PayoutStore, private readonly pays: PayMonthService) {}

  /** Une ou plusieurs paies versées le même jour, par le même moyen : tout ou rien. */
  add(ctx: RequestContext, month: string, dto: AddPayoutsDto, meta: Meta): Promise<PayMonth> {
    return this.scope.run(ctx, 'payments.track.update', month, async (trx, company) => {
      if (dto.paidOn > company.today) throw apiError.invalidField('paidOn', 'notFuture');
      if (dto.paidOn < monthStart(month)) throw apiError.invalidField('paidOn', 'notBeforeMonth');
      await this.payouts.lock(trx, ctx);
      const pays = await this.sources.load(trx, ctx, month, await loadPayrollSettings(trx));
      const before = await this.payouts.load(trx, ctx, month);
      for (const item of dto.items) {
        const pay = this.validated(pays.find((p) => p.person.id === item.employeeId));
        const mine = before.filter((p) => p.employeeId === item.employeeId);
        const { remaining } = settle(pay.total, mine);
        // Un second envoi du même versement voit un reste différent : il est refusé.
        if (minorOf(item.remaining, company, 'remaining') !== remaining) throw apiError.conflict('payment_changed', 'Ce versement a changé depuis son affichage : relisez-le.');
        const amount = minorOf(item.amount, company);
        if (amount === 0) throw apiError.invalidField('amount', 'min');
        if (amount > remaining) throw apiError.invalidField('amount', 'max');
        const payout = { month, employeeId: item.employeeId, paidOn: dto.paidOn, method: dto.method, amount, reference: dto.reference ?? null };
        const id = await this.payouts.add(trx, ctx, payout);
        await this.payouts.sync(trx, ctx, month, item.employeeId, amount === remaining ? 'paid' : 'partial');
        await writeAudit(trx, ctx, { action: 'payroll.payout.recorded', resourceType: 'employee', resourceId: item.employeeId, ...meta,
          details: { month, payout: id, paidOn: dto.paidOn, method: dto.method, partial: amount < remaining } });
        await notify(trx, { to: { employee: item.employeeId }, kind: 'pay.payout', subjectId: id, data: { month } });
      }
      return this.pays.monthView(trx, ctx, month, company);
    });
  }

  /** Saisi par erreur, ou échoué : il ne compte plus, mais reste visible avec son motif. */
  cancel(ctx: RequestContext, month: string, employeeId: string, id: string, reason: string, meta: Meta): Promise<PaySheet> {
    return this.scope.run(ctx, 'payments.track.update', month, async (trx, company) => {
      await this.payouts.lock(trx, ctx);
      const payouts = await this.payouts.load(trx, ctx, month, employeeId);
      const target = payouts.find((p) => p.id === id);
      if (!target) throw apiError.resourceNotFound();
      if (target.cancelled) throw apiError.conflict('payout_cancelled', 'Ce versement est déjà annulé.');
      await this.payouts.cancel(trx, ctx, id, reason);
      const total = await this.total(trx, ctx, month, employeeId);
      await this.payouts.sync(trx, ctx, month, employeeId, settle(total, payouts.filter((p) => p.id !== id)).status);
      await writeAudit(trx, ctx, { action: 'payroll.payout.cancelled', resourceType: 'employee', resourceId: employeeId, ...meta, details: { month, payout: id } });
      await dropNotifications(trx, 'pay.payout', id);
      return this.pays.sheetView(trx, ctx, month, employeeId, company);
    });
  }

  private async total(trx: Trx, ctx: RequestContext, month: string, employeeId: string): Promise<number> {
    const [pay] = await this.sources.load(trx, ctx, month, await loadPayrollSettings(trx), employeeId);
    return this.validated(pay).total;
  }

  private validated(pay: PersonPay | undefined): PersonPay {
    if (!pay) throw apiError.employeeNotFound();
    if (pay.stored?.status !== 'validated') throw apiError.payNotValidated();
    return pay;
  }
}
