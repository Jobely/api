import { Injectable } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { sql } from 'kysely';
import { DbService, Trx } from '../database/db.service';
import type { RequestContext } from '../database/request-context';
import { monthStart } from './pay-engine';
import { PayrollCrypto } from './payroll-crypto';

export const PAYOUT_METHODS = ['cash', 'bank_transfer', 'mobile_money', 'cheque', 'other'] as const;
export type PayoutMethod = (typeof PAYOUT_METHODS)[number];

/** Ce que l'entreprise dit avoir payé. Annulé : conservé, sans compter. */
export interface Payout {
  id: string;
  month: string;
  employeeId: string;
  paidOn: string;
  method: PayoutMethod;
  amount: number;
  reference: string | null;
  at: Date;
  by: string | null;
  cancelled: { reason: string; at: Date; by: string | null } | null;
}

export type PaymentStatus = 'pending' | 'partial' | 'paid';
export interface Settlement { status: PaymentStatus; paid: number; remaining: number }

/** Où en est le paiement d'une paie validée. Rien à verser (total nul) : payée. */
export function settle(total: number, payouts: readonly Payout[]): Settlement {
  const paid = payouts.reduce((sum, p) => sum + (p.cancelled ? 0 : p.amount), 0);
  const remaining = total - paid;
  return { status: remaining <= 0 ? 'paid' : paid > 0 ? 'partial' : 'pending', paid, remaining };
}

const payoutContext = (ctx: RequestContext, id: string, month: string, employeeId: string) => `payout:${ctx.companyId}:${id}:${month}:${employeeId}`;
const cancelContext = (ctx: RequestContext, id: string) => `payout-cancel:${ctx.companyId}:${id}`;

/** Seul accès à payroll.payout. */
@Injectable()
export class PayoutStore {
  constructor(private readonly db: DbService, private readonly crypto: PayrollCrypto) {}

  /** Du plus ancien au plus récent ; null : tous les mois, ou toutes les personnes. */
  async load(trx: Trx, ctx: RequestContext, month: string | null, employeeId: string | null = null): Promise<Payout[]> {
    const { rows } = await this.db.asPayroll(trx, () => sql<Omit<Payout, 'amount' | 'reference' | 'cancelled'> & {
      data: Buffer; keyId: string; cancelData: Buffer | null; cancelKeyId: string | null; cancelledAt: Date | null; cancelledBy: string | null;
    }>`
      select p.id, to_char(lower(m.period), 'YYYY-MM') as month, o.employee_id as "employeeId", p.paid_on::text as "paidOn", p.method, p.data_enc as data, p.key_id as "keyId",
             p.created_at as at, (select h.first_name || ' ' || h.last_name from hr.employee h where h.membership_id = p.created_by_membership_id) as by,
             x.data_enc as "cancelData", x.key_id as "cancelKeyId", x.created_at as "cancelledAt",
             (select h.first_name || ' ' || h.last_name from hr.employee h where h.membership_id = x.created_by_membership_id) as "cancelledBy"
      from payroll.payout p join payroll.payment_obligation o on o.id = p.obligation_id join payroll.pay_period m on m.id = o.pay_period_id
      left join payroll.payout_cancellation x on x.payout_id = p.id
      where (${month && monthStart(month)}::date is null or lower(m.period) = ${month && monthStart(month)}::date)
        and (${employeeId}::uuid is null or o.employee_id = ${employeeId})
      order by p.paid_on, p.created_at, p.id`.execute(trx));
    return rows.map(({ data, keyId, cancelData, cancelKeyId, cancelledAt, cancelledBy, ...p }) => ({
      ...p, ...this.crypto.decrypt<Pick<Payout, 'amount' | 'reference'>>(data, keyId, payoutContext(ctx, p.id, p.month, p.employeeId)),
      cancelled: cancelData && { ...this.crypto.decrypt<{ reason: string }>(cancelData, cancelKeyId!, cancelContext(ctx, p.id)), at: cancelledAt!, by: cancelledBy },
    }));
  }

  async add(trx: Trx, ctx: RequestContext, p: Pick<Payout, 'month' | 'employeeId' | 'paidOn' | 'method' | 'amount' | 'reference'>): Promise<string> {
    const id = randomUUID();
    const { data, keyId } = this.crypto.encrypt({ amount: p.amount, reference: p.reference }, payoutContext(ctx, id, p.month, p.employeeId));
    await this.db.asPayroll(trx, () => sql`
      insert into payroll.payout (company_id, id, obligation_id, paid_on, method, data_enc, key_id, created_by_membership_id)
      select ${ctx.companyId}, ${id}, o.id, ${p.paidOn}::date, ${p.method}, ${data}, ${keyId}, ${ctx.membershipId}
      from payroll.payment_obligation o where ${this.of(p.month, p.employeeId)}`.execute(trx));
    return id;
  }

  async cancel(trx: Trx, ctx: RequestContext, id: string, reason: string): Promise<void> {
    const { data, keyId } = this.crypto.encrypt({ reason }, cancelContext(ctx, id));
    await this.db.asPayroll(trx, () => sql`
      insert into payroll.payout_cancellation (company_id, payout_id, data_enc, key_id, created_by_membership_id)
      values (${ctx.companyId}, ${id}, ${data}, ${keyId}, ${ctx.membershipId})`.execute(trx));
  }

  /** Le statut en base suit les versements : il permet de filtrer sans déchiffrer. */
  async sync(trx: Trx, ctx: RequestContext, month: string, employeeId: string, status: PaymentStatus): Promise<void> {
    await this.db.asPayroll(trx, () => sql`
      update payroll.payment_obligation o
      set status_definition_id = (select id from payroll.payment_status_definition where company_id = ${ctx.companyId} and code = ${status})
      where ${this.of(month, employeeId)}`.execute(trx));
  }

  lock(trx: Trx, ctx: RequestContext) {
    return this.db.asPayroll(trx, () => sql`select payroll.lock_payroll(${ctx.companyId})`.execute(trx));
  }

  private of(month: string, employeeId: string) {
    return sql`o.employee_id = ${employeeId} and o.pay_period_id = (select id from payroll.pay_period where lower(period) = ${monthStart(month)}::date)`;
  }
}
