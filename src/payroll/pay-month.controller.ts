import { Body, Controller, Delete, Get, Headers, HttpCode, Ip, Param, Patch, Post, Put } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Auth } from '../auth/jwt-auth.guard';
import { RequirePermission } from '../auth/permission.guard';
import type { RequestContext } from '../database/request-context';
import { MonthParam } from '../time-periods/dto/time-period.dto';
import { AddPayExtraDto, PayExtraParam, PayLineParam, PayrollSettingsDto, PaySheetParam, SeenPaysDto, SetPayLineDto } from './dto/pay-month.dto';
import { PayMonthService } from './pay-month.service';

@ApiTags('payroll')
@Controller('payroll')
export class PayMonthController {
  constructor(private readonly pay: PayMonthService) {}

  @Get('settings')
  @RequirePermission('payroll.estimate.view')
  settings(@Auth() ctx: RequestContext) {
    return this.pay.settings(ctx);
  }

  @Patch('settings')
  @RequirePermission('payroll.validate')
  updateSettings(@Auth() ctx: RequestContext, @Body() dto: PayrollSettingsDto, @Ip() ip: string, @Headers('user-agent') userAgent?: string) {
    return this.pay.updateSettings(ctx, dto, { ip, userAgent });
  }

  /** Ses propres paies, une fois validées. */
  @Get('mine')
  @RequirePermission('payroll.own.view')
  own(@Auth() ctx: RequestContext, @Ip() ip: string, @Headers('user-agent') userAgent?: string) {
    return this.pay.own(ctx, { ip, userAgent });
  }

  @Get('mine/:month')
  @RequirePermission('payroll.own.view')
  ownMonth(@Auth() ctx: RequestContext, @Param() { month }: MonthParam, @Ip() ip: string, @Headers('user-agent') userAgent?: string) {
    return this.pay.ownMonth(ctx, month, { ip, userAgent });
  }

  /** Paies du mois : calculées en direct, puis figées une fois validées. */
  @Get('months/:month')
  @RequirePermission('payroll.estimate.view')
  month(@Auth() ctx: RequestContext, @Param() { month }: MonthParam, @Ip() ip: string, @Headers('user-agent') userAgent?: string) {
    return this.pay.month(ctx, month, { ip, userAgent });
  }

  @Post('months/:month/prepare')
  @HttpCode(200)
  @RequirePermission('compensation.configure')
  prepare(@Auth() ctx: RequestContext, @Param() { month }: MonthParam, @Body() dto: SeenPaysDto, @Ip() ip: string, @Headers('user-agent') userAgent?: string) {
    return this.pay.prepare(ctx, month, dto.items, { ip, userAgent });
  }

  /** Mot de passe confirmé exigé. Jobely ne verse rien : l'entreprise paie elle-même. */
  @Post('months/:month/validate')
  @HttpCode(200)
  @RequirePermission('payroll.validate')
  validate(@Auth() ctx: RequestContext, @Param() { month }: MonthParam, @Body() dto: SeenPaysDto, @Ip() ip: string, @Headers('user-agent') userAgent?: string) {
    return this.pay.validate(ctx, month, dto.items, { ip, userAgent });
  }

  @Get('months/:month/employees/:employeeId')
  @RequirePermission('payroll.estimate.view')
  sheet(@Auth() ctx: RequestContext, @Param() { month, employeeId }: PaySheetParam, @Ip() ip: string, @Headers('user-agent') userAgent?: string) {
    return this.pay.sheet(ctx, month, employeeId, { ip, userAgent });
  }

  @Put('months/:month/employees/:employeeId/lines/:key')
  @RequirePermission('compensation.configure')
  setLine(@Auth() ctx: RequestContext, @Param() { month, employeeId, key }: PayLineParam, @Body() dto: SetPayLineDto,
    @Ip() ip: string, @Headers('user-agent') userAgent?: string) {
    return this.pay.setLine(ctx, month, employeeId, key, dto, { ip, userAgent });
  }

  /** Revient à la valeur proposée. */
  @Delete('months/:month/employees/:employeeId/lines/:key')
  @RequirePermission('compensation.configure')
  clearLine(@Auth() ctx: RequestContext, @Param() { month, employeeId, key }: PayLineParam, @Ip() ip: string, @Headers('user-agent') userAgent?: string) {
    return this.pay.clearLine(ctx, month, employeeId, key, { ip, userAgent });
  }

  /** Prime, frais remboursés, avance ou retenue. */
  @Post('months/:month/employees/:employeeId/extras')
  @RequirePermission('compensation.configure')
  addExtra(@Auth() ctx: RequestContext, @Param() { month, employeeId }: PaySheetParam, @Body() dto: AddPayExtraDto,
    @Ip() ip: string, @Headers('user-agent') userAgent?: string) {
    return this.pay.addExtra(ctx, month, employeeId, dto, { ip, userAgent });
  }

  @Delete('months/:month/employees/:employeeId/extras/:id')
  @RequirePermission('compensation.configure')
  removeExtra(@Auth() ctx: RequestContext, @Param() { month, employeeId, id }: PayExtraParam, @Ip() ip: string, @Headers('user-agent') userAgent?: string) {
    return this.pay.clearLine(ctx, month, employeeId, `extra-${id}`, { ip, userAgent });
  }
}
