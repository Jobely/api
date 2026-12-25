import { Body, Controller, Get, Headers, Ip, Put } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Auth } from '../auth/jwt-auth.guard';
import { RequirePermission } from '../auth/permission.guard';
import type { RequestContext } from '../database/request-context';
import { RemindersDto } from './dto/reminders.dto';
import { ReminderSettingsService } from './reminder-settings.service';

/** Rappels de l'entreprise : le propriétaire et les RH, qui clôturent aussi les mois. */
@ApiTags('notifications')
@Controller('notifications/reminders')
export class RemindersController {
  constructor(private readonly settings: ReminderSettingsService) {}

  @Get()
  @RequirePermission(['company.settings.manage', 'attendance.close_period'])
  get(@Auth() ctx: RequestContext, @Ip() ip: string, @Headers('user-agent') userAgent?: string) {
    return this.settings.get(ctx, { ip, userAgent });
  }

  @Put()
  @RequirePermission(['company.settings.manage', 'attendance.close_period'])
  set(@Auth() ctx: RequestContext, @Body() dto: RemindersDto, @Ip() ip: string, @Headers('user-agent') userAgent?: string) {
    return this.settings.set(ctx, dto, { ip, userAgent });
  }
}
