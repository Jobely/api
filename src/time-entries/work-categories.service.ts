import { Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import { writeAudit } from '../audit/audit';
import { apiError } from '../common/api-error';
import { shownName } from '../common/lang';
import { mapPgError } from '../common/pg-error';
import { DbService, Trx } from '../database/db.service';
import type { RequestContext } from '../database/request-context';
import type { CreateWorkCategoryDto, UpdateWorkCategoryDto } from './dto/work-category.dto';

export interface WorkCategory { id: string; name: string; isActive: boolean }
export interface WorkCategories { items: WorkCategory[] }

interface Meta { ip?: string; userAgent?: string }

/** Catégories de travail de l'entreprise, choisies au moment de déclarer des heures. */
@Injectable()
export class WorkCategoriesService {
  constructor(private readonly db: DbService) {}

  /** Celles que chacun peut choisir. */
  offered(ctx: RequestContext): Promise<WorkCategories> {
    return this.db.withContext(ctx, (trx) => this.load(trx, { activeOnly: true }));
  }

  all(ctx: RequestContext, meta: Meta): Promise<WorkCategories> {
    return this.manage(ctx, meta, (trx) => this.load(trx));
  }

  create(ctx: RequestContext, dto: CreateWorkCategoryDto, meta: Meta): Promise<WorkCategories> {
    return this.manage(ctx, meta, async (trx) => {
      const { rows } = await sql<{ id: string }>`
        insert into worktime.work_category (company_id, name) values (${ctx.companyId}, ${dto.name}) returning id`.execute(trx);
      await writeAudit(trx, ctx, { action: 'work_category.create', resourceType: 'work_category', resourceId: rows[0].id, ...meta });
      return this.load(trx);
    });
  }

  /** Les heures déjà déclarées gardent l'ancien nom. Une catégorie est obligatoire pour déclarer : il en reste toujours une. */
  update(ctx: RequestContext, id: string, dto: UpdateWorkCategoryDto, meta: Meta): Promise<WorkCategories> {
    return this.manage(ctx, meta, async (trx) => {
      if (dto.isActive === false) {
        // Verrou : deux désactivations simultanées ne peuvent pas retirer les deux dernières.
        const active = await sql<{ id: string }>`select id from worktime.work_category where is_active order by id for update`.execute(trx);
        if (active.rows.length === 1 && active.rows[0].id === id) {
          throw apiError.conflict('last_work_category', 'Il faut garder au moins une catégorie de travail.');
        }
      }
      const { rows } = await sql`
        update worktime.work_category set name = coalesce(${dto.name ?? null}, name), is_active = coalesce(${dto.isActive ?? null}, is_active)
        where id = ${id} returning id`.execute(trx);
      if (!rows[0]) return null;
      const fields = [dto.name !== undefined && 'name', dto.isActive !== undefined && 'isActive'].filter(Boolean).join(',');
      if (fields) {
        await writeAudit(trx, ctx, { action: 'work_category.update', resourceType: 'work_category', resourceId: id, ...meta, details: { fields } });
      }
      return this.load(trx);
    });
  }

  /** Ces réglages valent pour toute l'entreprise : un droit limité à un département ne suffit pas. `null` : introuvable. */
  private async manage<T>(ctx: RequestContext, meta: Meta, action: (trx: Trx) => Promise<T | null>): Promise<T> {
    const result = await this.db.withContext(ctx, async (trx) => {
      const { rows } = await sql<{ allowed: boolean }>`select iam.can_company(${ctx.membershipId}, 'projects.manage') as allowed`.execute(trx);
      if (rows[0].allowed) return action(trx);
      await writeAudit(trx, ctx, { action: 'access.denied', outcome: 'denied', ...meta, details: { permission: 'projects.manage', reason: 'out_of_scope' } });
      return 'denied' as const;
    }).catch((e) => { throw mapPgError(e); });
    if (result === 'denied') throw apiError.permissionDenied();
    if (result === null) throw apiError.resourceNotFound();
    return result;
  }

  /** « Général », la plus ancienne, reste en tête. */
  private async load(trx: Trx, { activeOnly = false } = {}): Promise<WorkCategories> {
    const { rows } = await sql<WorkCategory>`
      select c.id, ${shownName('work', 'c')} as name, c.is_active as "isActive" from worktime.work_category c
      where c.is_active or not ${activeOnly}::boolean order by c.is_active desc, c.created_at, c.name`.execute(trx);
    return { items: rows };
  }
}
