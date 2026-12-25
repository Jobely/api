import { Body, Controller, Get, Headers, HttpCode, Ip, Param, Post } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Auth } from '../auth/jwt-auth.guard';
import { RequirePermission } from '../auth/permission.guard';
import type { RequestContext } from '../database/request-context';
import { MonthParam, ReopenMonthDto } from './dto/time-period.dto';
import { TimePeriodsService } from './time-periods.service';

@ApiTags('time-periods')
@Controller('time-periods')
export class TimePeriodsController {
  constructor(private readonly periods: TimePeriodsService) {}

  /** Récapitulatif du mois : heures par collaborateur et ce qui empêche de clôturer. */
  @Get(':month')
  @RequirePermission('attendance.close_period')
  get(@Auth() ctx: RequestContext, @Param() { month }: MonthParam, @Ip() ip: string, @Headers('user-agent') userAgent?: string) {
    return this.periods.get(ctx, month, { ip, userAgent });
  }

  @Post(':month/close')
  @HttpCode(200)
  @RequirePermission('attendance.close_period')
  close(@Auth() ctx: RequestContext, @Param() { month }: MonthParam, @Ip() ip: string, @Headers('user-agent') userAgent?: string) {
    return this.periods.close(ctx, month, { ip, userAgent });
  }

  /** Propriétaire seulement : les heures étaient arrêtées pour la paie. */
  @Post(':month/reopen')
  @HttpCode(200)
  @RequirePermission('attendance.reopen_period')
  reopen(@Auth() ctx: RequestContext, @Param() { month }: MonthParam, @Body() dto: ReopenMonthDto,
    @Ip() ip: string, @Headers('user-agent') userAgent?: string) {
    return this.periods.reopen(ctx, month, dto.reason, { ip, userAgent });
  }
}
