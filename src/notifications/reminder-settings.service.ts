import { Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import { writeAudit } from '../audit/audit';
import { apiError } from '../common/api-error';
import { DbService, Trx } from '../database/db.service';
import type { RequestContext } from '../database/request-context';
import type { RemindersDto } from './dto/reminders.dto';

interface Person { id: string; firstName: string; lastName: string }
export interface ReminderSettings extends Omit<RemindersDto, 'excluded'> { excluded: Person[] }

interface Meta { ip?: string; userAgent?: string }

const OFF: ReminderSettings = { hours: 'off', reviewAfterDays: null, closeDay: null, sendHour: 9, excluded: [] };

/** Rappels choisis par l'entreprise : aucun au départ. Le propriétaire et les RH les règlent. */
@Injectable()
export class ReminderSettingsService {
  constructor(private readonly db: DbService) {}

  get(ctx: RequestContext, meta: Meta): Promise<ReminderSettings> {
    return this.manage(ctx, meta, (trx) => this.load(trx));
  }

  set(ctx: RequestContext, dto: RemindersDto, meta: Meta): Promise<ReminderSettings> {
    return this.manage(ctx, meta, async (trx) => {
      const { rows: [found] } = await sql<{ count: number }>`select count(*)::integer as count from hr.employee where id = any(${dto.excluded}::uuid[])`.execute(trx);
      if (found.count !== dto.excluded.length) throw apiError.invalidField('excluded', 'unknownEmployee');
      await sql`select platform.set_reminders(${dto.hours}, ${dto.reviewAfterDays}::integer, ${dto.closeDay}::integer, ${dto.sendHour}::integer, ${dto.excluded}::uuid[])`.execute(trx);
      await writeAudit(trx, ctx, { action: 'reminders.update', resourceType: 'company', resourceId: ctx.companyId, ...meta,
        details: { hours: dto.hours, reviewAfterDays: dto.reviewAfterDays, closeDay: dto.closeDay, sendHour: dto.sendHour, excluded: dto.excluded.length } });
      return this.load(trx);
    });
  }

  /** Ces réglages valent pour toute l'entreprise : un droit limité à un département ne suffit pas. */
  private async manage<T>(ctx: RequestContext, meta: Meta, action: (trx: Trx) => Promise<T>): Promise<T> {
    const result = await this.db.withContext(ctx, async (trx) => {
      const { rows: [r] } = await sql<{ allowed: boolean }>`select platform.can_set_reminders(${ctx.membershipId}) as allowed`.execute(trx);
      if (r.allowed) return { value: await action(trx) };
      await writeAudit(trx, ctx, { action: 'access.denied', outcome: 'denied', ...meta, details: { permission: 'company.settings.manage', reason: 'out_of_scope' } });
      return null;
    });
    if (!result) throw apiError.permissionDenied();
    return result.value;
  }

  private async load(trx: Trx): Promise<ReminderSettings> {
    const { rows: [settings] } = await sql<ReminderSettings>`
      select s.hours, s.review_after_days as "reviewAfterDays", s.close_day as "closeDay", s.send_hour as "sendHour",
             coalesce((select json_agg(json_build_object('id', e.id, 'firstName', e.first_name, 'lastName', e.last_name) order by e.last_name, e.first_name, e.id)
                       from platform.reminder_exclusion x join hr.employee e on e.id = x.employee_id), '[]'::json) as excluded
      from platform.reminder_setting s`.execute(trx);
    return settings ?? OFF;
  }
}
