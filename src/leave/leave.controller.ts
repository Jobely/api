import { Body, Controller, Delete, Get, Headers, HttpCode, Ip, Param, Patch, Post, Put, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Auth } from '../auth/jwt-auth.guard';
import { RequirePermission } from '../auth/permission.guard';
import { UuidPipe } from '../common/uuid.pipe';
import type { RequestContext } from '../database/request-context';
import { AdjustBalanceDto, BalanceQueryDto, CreateLeaveTypeDto, HolidayDto, HolidayYearDto, LeavePolicyDto, LimitCarryOverDto, UpdateLeaveTypeDto, YearEndQueryDto, YearParam } from './dto/leave.dto';
import { LeaveBalancesService } from './leave-balances.service';
import { LeaveSetupService } from './leave-setup.service';
import { LeaveYearEndService } from './leave-year-end.service';

@ApiTags('leave')
@Controller('leave')
export class LeaveController {
  constructor(private readonly setup: LeaveSetupService, private readonly balances: LeaveBalancesService,
    private readonly yearEnds: LeaveYearEndService) {}

  @Get('settings')
  @RequirePermission('leave.manage_types')
  settings(@Auth() ctx: RequestContext, @Ip() ip: string, @Headers('user-agent') userAgent?: string) {
    return this.setup.settings(ctx, { ip, userAgent });
  }

  @Put('settings')
  @RequirePermission('leave.manage_types')
  setPolicy(@Auth() ctx: RequestContext, @Body() dto: LeavePolicyDto, @Ip() ip: string, @Headers('user-agent') userAgent?: string) {
    return this.setup.setPolicy(ctx, dto.workingDays, { ip, userAgent });
  }

  @Post('types')
  @RequirePermission('leave.manage_types')
  createType(@Auth() ctx: RequestContext, @Body() dto: CreateLeaveTypeDto, @Ip() ip: string, @Headers('user-agent') userAgent?: string) {
    return this.setup.createType(ctx, dto, { ip, userAgent });
  }

  @Patch('types/:id')
  @RequirePermission('leave.manage_types')
  updateType(@Auth() ctx: RequestContext, @Param('id', UuidPipe) id: string, @Body() dto: UpdateLeaveTypeDto,
    @Ip() ip: string, @Headers('user-agent') userAgent?: string) {
    return this.setup.updateType(ctx, id, dto, { ip, userAgent });
  }

  @Get('holidays')
  @RequirePermission('leave.view')
  holidays(@Auth() ctx: RequestContext, @Query() { year }: HolidayYearDto) {
    return this.setup.holidays(ctx, year);
  }

  @Post('holidays')
  @RequirePermission('leave.manage_types')
  addHoliday(@Auth() ctx: RequestContext, @Body() dto: HolidayDto, @Ip() ip: string, @Headers('user-agent') userAgent?: string) {
    return this.setup.addHoliday(ctx, dto, { ip, userAgent });
  }

  @Delete('holidays/:id')
  @HttpCode(204)
  @RequirePermission('leave.manage_types')
  removeHoliday(@Auth() ctx: RequestContext, @Param('id', UuidPipe) id: string, @Ip() ip: string, @Headers('user-agent') userAgent?: string): Promise<void> {
    return this.setup.removeHoliday(ctx, id, { ip, userAgent });
  }

  @Get('balances')
  @RequirePermission('leave.view')
  getBalances(@Auth() ctx: RequestContext, @Query() { employeeId }: BalanceQueryDto, @Ip() ip: string, @Headers('user-agent') userAgent?: string) {
    return this.balances.get(ctx, employeeId, { ip, userAgent });
  }

  @Post('balances/adjust')
  @HttpCode(200)
  @RequirePermission('leave.adjust_balance')
  adjust(@Auth() ctx: RequestContext, @Body() dto: AdjustBalanceDto, @Ip() ip: string, @Headers('user-agent') userAgent?: string) {
    return this.balances.adjust(ctx, dto, { ip, userAgent });
  }

  @Get('year-end/:year')
  @RequirePermission('leave.adjust_balance')
  yearEnd(@Auth() ctx: RequestContext, @Param() { year }: YearParam, @Query() { keepDays }: YearEndQueryDto,
    @Ip() ip: string, @Headers('user-agent') userAgent?: string) {
    return this.yearEnds.get(ctx, year, keepDays, { ip, userAgent });
  }

  @Post('year-end/:year')
  @HttpCode(200)
  @RequirePermission('leave.adjust_balance')
  limitCarryOver(@Auth() ctx: RequestContext, @Param() { year }: YearParam, @Body() dto: LimitCarryOverDto,
    @Ip() ip: string, @Headers('user-agent') userAgent?: string) {
    return this.yearEnds.limit(ctx, year, dto, { ip, userAgent });
  }
}
