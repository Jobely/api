import { Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import { writeAudit } from '../audit/audit';
import { apiError } from '../common/api-error';
import { fromMinor } from '../common/money';
import { shownName } from '../common/lang';
import { mapPgError } from '../common/pg-error';
import { DbService, Trx } from '../database/db.service';
import type { RequestContext } from '../database/request-context';
import { PaymentProvider } from '../payments/payment-provider';
import type { ChangeSubscriptionDto, QuoteSubscriptionDto } from './dto/subscription.dto';

interface ClientMeta { ip?: string; userAgent?: string }
interface PriceRow { planId: string; interval: string; minor: string; currency: string; digits: number }
interface InvoiceRow {
  id: string; number: string | null; status: string; kind: string; plan: string; interval: string; currency: string; digits: number;
  price: string; credit: string; tax: string; total: string; periodStart: Date; periodEnd: Date;
  createdAt: Date; expiresAt: Date; paidAt: Date | null; lastPayment: string | null; buyerName: string; buyerCountry: string;
}
interface QuoteRow {
  kind: string; plan_id: string; billing_interval: string; currency: string; minor_digits: number;
  price_minor: string; credit_minor: string; total_minor: string; starts_at: Date; ends_at: Date; employees: number; limit: number | null;
}

/**
 * Abonnement de l'entreprise à Jobely. Accessible même quand l'accès est bloqué : c'est le seul moyen de le rétablir.
 * Toutes les règles et écritures sont en base (migration 018) ; ce service ne peut rien marquer comme payé.
 */
@Injectable()
export class SubscriptionService {
  constructor(private readonly db: DbService, private readonly payment: PaymentProvider) {}

  overview(ctx: RequestContext) {
    return this.run(ctx, async (trx) => {
      const s = (await sql<Record<string, never>>`
        select billing.subscription_state(s.company_id) as state,
               json_build_object('id', p.id, 'code', p.code, 'name', ${shownName('plan', 'p')}) as plan,
               s.trial_ends_at as "trialEndsAt", s.cancel_at_period_end as "cancelAtPeriodEnd",
               last.billing_interval as interval, last.ends_at as "paidUntil", last.grace_ends_at as "graceEndsAt",
               coalesce(billing.renewal_days_left(s.company_id) <= 7, false) as "renewalDue", -- même règle que les rappels
               (select json_build_object('planId', n.id, 'code', n.code, 'name', ${shownName('plan', 'n')}, 'startsAt', x.starts_at, 'interval', x.i, 'paid', x.paid)
                  from (select last.plan_id as id, last.billing_interval as i, last.starts_at, true as paid where last.starts_at > now()
                        union all
                        select s.scheduled_plan_id, s.scheduled_interval, last.ends_at, false where s.scheduled_plan_id is not null) x
                  join billing.plan n on n.id = x.id limit 1) as next,
               (select json_build_object('code', r.code, 'name', r.name, 'currency', r.currency) from billing.price_region r
                 where r.id = billing.company_region(s.company_id)) as region,
               (select count(*)::int from hr.employee e where e.company_id = s.company_id and e.status <> 'archived') as employees,
               billing.entitlement(s.company_id, 'max_employees') as "employeeLimit"
        from billing.subscription s
        join billing.plan p on p.id = billing.current_plan(s.company_id)
        left join lateral (select * from billing.paid_period pp where pp.company_id = s.company_id and pp.superseded_at is null
                           order by pp.ends_at desc limit 1) last on true
        where s.company_id = ${ctx.companyId}`.execute(trx)).rows[0];
      if (!s) throw apiError.resourceNotFound();
      const open = await this.readInvoices(trx, sql`and i.status = 'open' and i.expires_at > now()`);
      return { ...s, openInvoice: open[0] ?? null };
    });
  }

  /** Formules publiques dans la devise de l'entreprise. Sans prix : à proposer « sur demande ». */
  plans(ctx: RequestContext) {
    return this.run(ctx, async (trx) => {
      const plans = await sql<{ id: string }>`
        select p.id, p.code, ${shownName('plan', 'p')} as name, p.description, p.id = billing.current_plan(${ctx.companyId}) as "isCurrent",
               (select coalesce(json_object_agg(d.key, coalesce(pe.value, d.default_value) order by d.key), '{}')
                  from billing.entitlement_definition d
                  left join billing.plan_entitlement pe on pe.key = d.key and pe.plan_id = p.id) as entitlements
        from billing.plan p where p.is_public and p.is_active order by p.sort_order, p.code`.execute(trx);
      const prices = await sql<PriceRow>`
        select pp.plan_id as "planId", pp.billing_interval as interval, pp.amount_minor::text as minor, c.code as currency, c.minor_digits as digits
        from billing.plan_price pp join billing.currency c on c.code = pp.currency
        where pp.is_active and pp.region_id = billing.company_region(${ctx.companyId}) order by pp.billing_interval`.execute(trx);
      const { ok, trialDays } = (await sql<{ ok: boolean; trialDays: number }>`
        select billing.company_region(${ctx.companyId}) is not null as ok, trial_days as "trialDays" from billing.settings`.execute(trx)).rows[0];
      return {
        available: ok, // false : Jobely n'est pas encore vendu dans ce pays
        trialDays,
        // Vide : aucun prestataire configuré, ou qui n'encaisse pas la devise de la région.
        paymentMethods: prices.rows.every((p) => this.payment.supportsCurrency(p.currency)) ? this.payment.methods : [],
        plans: plans.rows.map((p) => ({
          ...p,
          prices: prices.rows.filter((x) => x.planId === p.id)
            .map((x) => ({ interval: x.interval, currency: x.currency, amount: fromMinor(x.minor, x.digits) })),
        })),
      };
    });
  }

  /** Aperçu exact de ce qui serait demandé, sans rien enregistrer. */
  quote(ctx: RequestContext, dto: QuoteSubscriptionDto) {
    return this.run(ctx, async (trx) => {
      const q = (await sql<QuoteRow>`
        select q.*, (select count(*)::int from hr.employee e where e.company_id = ${ctx.companyId} and e.status <> 'archived') as employees,
               coalesce((select pe.value from billing.plan_entitlement pe where pe.plan_id = q.plan_id and pe.key = 'max_employees'),
                        (select d.default_value from billing.entitlement_definition d where d.key = 'max_employees')) as limit
        from billing.quote_change(${ctx.companyId}, ${dto.planId ?? null}, ${dto.interval ?? null}) q`.execute(trx)).rows[0];
      const money = (m: string) => fromMinor(m, q.minor_digits);
      return {
        kind: q.kind, planId: q.plan_id, interval: q.billing_interval, currency: q.currency,
        price: money(q.price_minor), credit: money(q.credit_minor), total: money(q.total_minor),
        periodStart: q.starts_at, periodEnd: q.ends_at,
        employees: q.employees, employeeLimit: q.limit, // au-delà : personne n'est supprimé, les ajouts sont bloqués
      };
    });
  }

  /** Sans `dto` : renouvellement. Renvoie la facture à payer, ou null si le changement est seulement programmé. */
  change(ctx: RequestContext, dto: ChangeSubscriptionDto | null, meta: ClientMeta) {
    return this.run(ctx, async (trx) => {
      const r = (await sql<{ o_kind: string; o_invoice_id: string | null }>`
        select * from billing.request_change(${dto?.planId ?? null}, ${dto?.interval ?? null})`.execute(trx)).rows[0];
      await writeAudit(trx, ctx, {
        action: `subscription.${r.o_kind}`, resourceType: r.o_invoice_id ? 'invoice' : 'subscription', resourceId: r.o_invoice_id ?? undefined,
        ...meta, details: { planId: dto?.planId ?? null, interval: dto?.interval ?? null },
      });
      return { kind: r.o_kind, invoice: r.o_invoice_id ? (await this.readInvoices(trx, sql`and i.id = ${r.o_invoice_id}`))[0] : null };
    });
  }

  setCancellation(ctx: RequestContext, cancel: boolean, meta: ClientMeta): Promise<void> {
    return this.run(ctx, async (trx) => {
      await sql`select billing.set_cancellation(${cancel})`.execute(trx);
      await writeAudit(trx, ctx, { action: cancel ? 'subscription.cancel' : 'subscription.resume', resourceType: 'subscription', ...meta });
    });
  }

  /** Demandes en attente et factures réglées ; les demandes annulées ne sont pas montrées. */
  invoices(ctx: RequestContext) {
    return this.run(ctx, async (trx) => ({ items: await this.readInvoices(trx, sql`and i.status in ('open', 'paid')`) }));
  }

  invoice(ctx: RequestContext, id: string) {
    return this.run(ctx, async (trx) => {
      const [invoice] = await this.readInvoices(trx, sql`and i.id = ${id}`);
      if (!invoice) throw apiError.resourceNotFound();
      return invoice;
    });
  }

  private run<T>(ctx: RequestContext, fn: (trx: Trx) => Promise<T>): Promise<T> {
    return this.db.withContext(ctx, fn, { allowInactiveSubscription: true }).catch((e) => { throw mapPgError(e); });
  }

  /** La RLS limite toujours la lecture à l'entreprise du contexte. */
  private async readInvoices(trx: Trx, filter: ReturnType<typeof sql>) {
    const { rows } = await sql<InvoiceRow>`
      select i.id, i.invoice_number as number, i.kind, app.shown_text('plan.' || p.code, i.plan_name) as plan, i.billing_interval as interval,
             case when i.status = 'open' and i.expires_at <= now() then 'expired' else i.status end as status,
             i.currency, c.minor_digits as digits, i.price_minor::text as price, i.credit_minor::text as credit,
             i.tax_minor::text as tax, i.total_minor::text as total, i.period_start as "periodStart", i.period_end as "periodEnd",
             i.created_at as "createdAt", i.expires_at as "expiresAt", i.paid_at as "paidAt",
             (select a.status from billing.payment_attempt a where a.invoice_id = i.id order by a.created_at desc limit 1) as "lastPayment",
             i.buyer_name as "buyerName", i.buyer_country as "buyerCountry"
      from billing.invoice i join billing.currency c on c.code = i.currency join billing.plan p on p.id = i.plan_id
      where true ${filter} order by i.created_at desc, i.id limit 100`.execute(trx);
    return rows.map(({ digits, ...i }) => ({
      ...i, price: fromMinor(i.price, digits), credit: fromMinor(i.credit, digits), tax: fromMinor(i.tax, digits), total: fromMinor(i.total, digits),
    }));
  }
}
