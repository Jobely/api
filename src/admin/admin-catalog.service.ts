import { Injectable } from '@nestjs/common';
import { RawBuilder, sql } from 'kysely';
import { apiError } from '../common/api-error';
import { fromMinor, toMinor } from '../common/money';
import { mapPgError } from '../common/pg-error';
import { DbService, Trx } from '../database/db.service';
import { AdminContext, writeAdminAudit } from './admin-auth.service';
import type { CreatePlanDto, CreateRegionDto, SetPriceDto, UpdatePlanDto, UpdateRegionDto, UpdateSettingsDto } from './dto/admin.dto';

interface PriceRow { id: string; planId: string; regionId: string; region: string; interval: string; currency: string; minor: string; digits: number }

/** Formules, limites, prix, régions et réglages commerciaux. Chaque modification est auditée. */
@Injectable()
export class AdminCatalogService {
  constructor(private readonly db: DbService) {}

  // ------------------------------------------------------------------ lecture
  listPlans() {
    return this.db.withAdmin((trx) => this.readPlans(trx));
  }

  listEntitlements() {
    return this.db.withAdmin(async (trx) => (await sql`
      select key, description, value_type as "valueType", default_value as "defaultValue"
      from billing.entitlement_definition order by key`.execute(trx)).rows);
  }

  listCurrencies() {
    return this.db.withAdmin(async (trx) => (await sql`
      select code, name, minor_digits as "minorDigits" from billing.currency order by code`.execute(trx)).rows);
  }

  listRegions() {
    return this.db.withAdmin((trx) => this.readRegions(trx));
  }

  getSettings() {
    return this.db.withAdmin((trx) => this.readSettings(trx));
  }

  // ----------------------------------------------------------------- formules
  createPlan(admin: AdminContext, dto: CreatePlanDto) {
    return this.write(async (trx) => {
      const { rows } = await sql<{ id: string }>`
        insert into billing.plan (code, name, description, is_public, sort_order)
        values (${dto.code}, ${dto.name}, ${dto.description ?? null}, ${dto.isPublic}, ${dto.sortOrder}) returning id`.execute(trx);
      await writeAdminAudit(trx, admin, 'admin.plan.created', { type: 'plan', id: rows[0].id }, { code: dto.code });
      return this.readPlan(trx, rows[0].id);
    });
  }

  updatePlan(admin: AdminContext, id: string, dto: UpdatePlanDto) {
    return this.write(async (trx) => {
      if (dto.isActive === false) {
        const s = await sql<{ trial_plan_id: string }>`select trial_plan_id from billing.settings for update`.execute(trx);
        if (s.rows[0].trial_plan_id === id) throw apiError.conflict('trial_plan_required', 'Cette formule sert aux essais : choisissez-en une autre avant de la désactiver.');
      }
      const fields = await this.applyUpdate(trx, sql`billing.plan`, id, {
        name: dto.name, description: dto.description, is_public: dto.isPublic, is_active: dto.isActive, sort_order: dto.sortOrder,
      });
      await writeAdminAudit(trx, admin, 'admin.plan.updated', { type: 'plan', id }, { fields });
      return this.readPlan(trx, id);
    });
  }

  /** Effet immédiat pour tous les abonnés. Baisser une limite ne supprime personne : seuls les ajouts sont bloqués. */
  setEntitlement(admin: AdminContext, planId: string, key: string, value: unknown) {
    return this.write(async (trx) => {
      await this.lockPlan(trx, planId);
      const def = await sql<{ value_type: string }>`select value_type from billing.entitlement_definition where key = ${key}`.execute(trx);
      if (!def.rows[0]) throw apiError.resourceNotFound();
      if (!isValidEntitlement(def.rows[0].value_type, value)) throw apiError.invalidField('value', def.rows[0].value_type);
      const json = JSON.stringify(value);
      await sql`insert into billing.plan_entitlement (plan_id, key, value) values (${planId}, ${key}, ${json}::jsonb)
                on conflict (plan_id, key) do update set value = excluded.value`.execute(trx);
      await writeAdminAudit(trx, admin, 'admin.plan.entitlement_set', { type: 'plan', id: planId }, { key, value: json });
      return this.readPlan(trx, planId);
    });
  }

  /** Revient à la valeur par défaut du droit. */
  unsetEntitlement(admin: AdminContext, planId: string, key: string) {
    return this.write(async (trx) => {
      await this.lockPlan(trx, planId);
      const { rows } = await sql`delete from billing.plan_entitlement where plan_id = ${planId} and key = ${key} returning key`.execute(trx);
      if (rows.length === 0) throw apiError.resourceNotFound();
      await writeAdminAudit(trx, admin, 'admin.plan.entitlement_unset', { type: 'plan', id: planId }, { key });
      return this.readPlan(trx, planId);
    });
  }

  // --------------------------------------------------------------------- prix
  /** Remplace le prix en vigueur ; l'ancien est conservé, désactivé, pour l'historique. */
  setPrice(admin: AdminContext, planId: string, dto: SetPriceDto) {
    return this.write(async (trx) => {
      await this.lockPlan(trx, planId);
      const region = (await sql<{ currency: string; digits: number }>`
        select r.currency, c.minor_digits as digits from billing.price_region r
        join billing.currency c on c.code = r.currency where r.id = ${dto.regionId}`.execute(trx)).rows[0];
      if (!region) throw apiError.invalidField('regionId', 'exists');
      const minor = toMinor(dto.amount, region.digits);
      if (minor === null) throw apiError.invalidField('amount', `maxDecimals:${region.digits}`);
      await this.deactivatePrices(trx, sql`plan_id = ${planId} and region_id = ${dto.regionId} and billing_interval = ${dto.interval}`);
      const { rows } = await sql<{ id: string }>`
        insert into billing.plan_price (plan_id, billing_interval, currency, amount_minor, region_id)
        values (${planId}, ${dto.interval}, ${region.currency}, ${minor}, ${dto.regionId}) returning id`.execute(trx);
      await writeAdminAudit(trx, admin, 'admin.plan.price_set', { type: 'plan_price', id: rows[0].id }, { planId, regionId: dto.regionId, interval: dto.interval });
      return this.readPlan(trx, planId);
    });
  }

  removePrice(admin: AdminContext, planId: string, priceId: string) {
    return this.write(async (trx) => {
      await this.lockPlan(trx, planId);
      const removed = await this.deactivatePrices(trx, sql`plan_id = ${planId} and id = ${priceId}`);
      if (removed === 0) throw apiError.resourceNotFound();
      await writeAdminAudit(trx, admin, 'admin.plan.price_removed', { type: 'plan_price', id: priceId }, { planId });
      return this.readPlan(trx, planId);
    });
  }

  // ------------------------------------------------------------------ régions
  createRegion(admin: AdminContext, dto: CreateRegionDto) {
    return this.write(async (trx) => {
      const { rows } = await sql<{ id: string }>`
        insert into billing.price_region (code, name, currency) values (${dto.code}, ${dto.name}, ${dto.currency}) returning id`.execute(trx);
      await this.addCountries(trx, rows[0].id, dto.countries);
      await writeAdminAudit(trx, admin, 'admin.region.created', { type: 'price_region', id: rows[0].id }, { code: dto.code, currency: dto.currency });
      return this.readRegion(trx, rows[0].id);
    });
  }

  updateRegion(admin: AdminContext, id: string, dto: UpdateRegionDto) {
    return this.write(async (trx) => {
      const fields = await this.applyUpdate(trx, sql`billing.price_region`, id, { name: dto.name, is_active: dto.isActive }, dto.countries !== undefined);
      if (dto.countries) {
        await sql`delete from billing.price_region_country where region_id = ${id}`.execute(trx);
        await this.addCountries(trx, id, dto.countries);
      }
      await writeAdminAudit(trx, admin, 'admin.region.updated', { type: 'price_region', id }, {
        fields, ...(dto.countries ? { countries: [...dto.countries].sort().join(',') } : {}),
      });
      return this.readRegion(trx, id);
    });
  }

  // ---------------------------------------------------- paiements à vérifier
  paymentsToReview() {
    return this.db.withAdmin(async (trx) => (await sql<{ minor: string; digits: number }>`select * from billing.payments_to_review()`.execute(trx)).rows
      .map(({ minor, digits, ...p }) => ({ ...p, amount: fromMinor(minor, digits) })));
  }

  closePaymentReview(admin: AdminContext, id: string): Promise<void> {
    return this.write(async (trx) => {
      const { rows } = await sql<{ ok: boolean }>`select billing.close_payment_review(${id}) as ok`.execute(trx);
      if (!rows[0].ok) throw apiError.resourceNotFound();
      await writeAdminAudit(trx, admin, 'admin.payment.review_closed', { type: 'payment_attempt', id });
    });
  }

  // ----------------------------------------------------------------- réglages
  updateSettings(admin: AdminContext, dto: UpdateSettingsDto) {
    return this.write(async (trx) => {
      await sql`select 1 from billing.settings for update`.execute(trx);
      if (dto.trialPlanId) {
        const plan = await this.lockPlan(trx, dto.trialPlanId, () => apiError.invalidField('trialPlanId', 'exists'));
        if (!plan.is_active) throw apiError.conflict('plan_inactive', 'Cette formule est désactivée.');
      }
      const fields = await this.applyUpdate(trx, sql`billing.settings`, null, {
        trial_plan_id: dto.trialPlanId, trial_days: dto.trialDays, grace_days: dto.graceDays, default_region_id: dto.defaultRegionId,
      });
      await writeAdminAudit(trx, admin, 'admin.settings.updated', { type: 'billing_settings' }, { fields });
      return this.readSettings(trx);
    });
  }

  // ------------------------------------------------------------------ interne
  private write<T>(fn: (trx: Trx) => Promise<T>): Promise<T> {
    return this.db.withAdmin(fn).catch((e) => { throw mapPgError(e); });
  }

  /** Applique les colonnes définies et renvoie leurs noms ; `id` null vise la ligne unique de réglages. */
  private async applyUpdate(
    trx: Trx, table: RawBuilder<unknown>, id: string | null, values: Record<string, unknown>, otherChanges = false,
  ): Promise<string> {
    const columns = Object.keys(values).filter((c) => values[c] !== undefined);
    if (columns.length === 0 && !otherChanges) throw apiError.invalidField('body', 'isNotEmpty');
    const where = id ? sql`id = ${id}` : sql`singleton`;
    // Sans colonne à changer, la mise à jour neutre verrouille la ligne et vérifie qu'elle existe.
    const set = columns.length ? sql.join(columns.map((c) => sql`${sql.ref(c)} = ${values[c]}`)) : sql`updated_at = now()`;
    const { rows } = await sql`update ${table} set ${set} where ${where} returning 1 as ok`.execute(trx);
    if (rows.length === 0) throw apiError.resourceNotFound();
    return columns.join(',');
  }

  private async lockPlan(trx: Trx, id: string, missing = () => apiError.resourceNotFound()): Promise<{ is_active: boolean }> {
    const { rows } = await sql<{ is_active: boolean }>`select is_active from billing.plan where id = ${id} for update`.execute(trx);
    if (!rows[0]) throw missing();
    return rows[0];
  }

  private async deactivatePrices(trx: Trx, where: RawBuilder<unknown>): Promise<number> {
    const { rows } = await sql`update billing.plan_price set is_active = false, deactivated_at = now()
                               where is_active and ${where} returning id`.execute(trx);
    return rows.length;
  }

  private async addCountries(trx: Trx, regionId: string, countries: string[]): Promise<void> {
    if (countries.length === 0) return;
    await sql`insert into billing.price_region_country (country_code, region_id)
              select c, ${regionId}::uuid from unnest(${countries}::text[]) c`.execute(trx);
  }

  private async readPlans(trx: Trx, id?: string) {
    const plans = await sql<{ id: string }>`
      select p.id, p.code, p.name, p.description, p.is_public as "isPublic", p.is_active as "isActive", p.sort_order as "sortOrder",
             (select coalesce(json_object_agg(d.key, coalesce(pe.value, d.default_value) order by d.key), '{}')
                from billing.entitlement_definition d
                left join billing.plan_entitlement pe on pe.key = d.key and pe.plan_id = p.id) as entitlements,
             array(select pe.key from billing.plan_entitlement pe where pe.plan_id = p.id order by pe.key) as "customizedEntitlements"
      from billing.plan p ${id ? sql`where p.id = ${id}` : sql``} order by p.sort_order, p.code`.execute(trx);
    const prices = await sql<PriceRow>`
      select pp.id, pp.plan_id as "planId", r.id as "regionId", r.code as region, pp.billing_interval as interval,
             pp.currency, pp.amount_minor::text as minor, c.minor_digits as digits
      from billing.plan_price pp join billing.price_region r on r.id = pp.region_id join billing.currency c on c.code = pp.currency
      where pp.is_active ${id ? sql`and pp.plan_id = ${id}` : sql``} order by r.code, pp.billing_interval`.execute(trx);
    return plans.rows.map((p) => ({
      ...p,
      prices: prices.rows.filter((x) => x.planId === p.id).map((x) => ({
        id: x.id, regionId: x.regionId, region: x.region, interval: x.interval, currency: x.currency, amount: fromMinor(x.minor, x.digits),
      })),
    }));
  }

  private async readPlan(trx: Trx, id: string) {
    return (await this.readPlans(trx, id))[0];
  }

  private async readRegions(trx: Trx, id?: string) {
    return (await sql`
      select r.id, r.code, r.name, r.currency, r.is_active as "isActive",
             array(select rc.country_code::text from billing.price_region_country rc where rc.region_id = r.id order by 1) as countries
      from billing.price_region r ${id ? sql`where r.id = ${id}` : sql``} order by r.code`.execute(trx)).rows;
  }

  private async readRegion(trx: Trx, id: string) {
    return (await this.readRegions(trx, id))[0];
  }

  private async readSettings(trx: Trx) {
    return (await sql`select trial_plan_id as "trialPlanId", trial_days as "trialDays", grace_days as "graceDays",
                             default_region_id as "defaultRegionId" from billing.settings`.execute(trx)).rows[0];
  }
}

/** null (illimité) n'a de sens que pour une limite chiffrée. */
function isValidEntitlement(type: string, value: unknown): boolean {
  switch (type) {
    case 'integer': return value === null || (Number.isInteger(value) && (value as number) >= 0 && (value as number) <= 1_000_000);
    case 'boolean': return typeof value === 'boolean';
    case 'text': return typeof value === 'string' && value.length <= 500;
    default: return false;
  }
}
