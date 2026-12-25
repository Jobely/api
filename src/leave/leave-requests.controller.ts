import { Body, Controller, Get, Headers, HttpCode, Ip, Param, Post, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Auth } from '../auth/jwt-auth.guard';
import { RequirePermission } from '../auth/permission.guard';
import { UuidPipe } from '../common/uuid.pipe';
import type { RequestContext } from '../database/request-context';
import { AbsencesDto, ApproveLeaveDto, CancelLeaveDto, LeaveListDto, LeaveReasonDto, PreviewLeaveDto, SubmitLeaveDto } from './dto/leave-request.dto';
import { LeaveRequestsService } from './leave-requests.service';

@ApiTags('leave')
@Controller('leave')
export class LeaveRequestsController {
  constructor(private readonly requests: LeaveRequestsService) {}

  @Get('types')
  @RequirePermission('leave.view')
  types(@Auth() ctx: RequestContext) {
    return this.requests.types(ctx);
  }

  @Get('todo')
  @RequirePermission('leave.review')
  todo(@Auth() ctx: RequestContext) {
    return this.requests.todo(ctx);
  }

  @Get('absences')
  @RequirePermission('leave.review')
  absences(@Auth() ctx: RequestContext, @Query() query: AbsencesDto) {
    return this.requests.absences(ctx, query);
  }

  // Pour soi : leave.request. Pour un autre : leave.review sur ce collaborateur.
  @Post('requests/preview')
  @HttpCode(200)
  @RequirePermission(['leave.request', 'leave.review'])
  preview(@Auth() ctx: RequestContext, @Body() dto: PreviewLeaveDto, @Ip() ip: string, @Headers('user-agent') userAgent?: string) {
    return this.requests.preview(ctx, dto, { ip, userAgent });
  }

  @Post('requests')
  @RequirePermission(['leave.request', 'leave.review'])
  submit(@Auth() ctx: RequestContext, @Body() dto: SubmitLeaveDto, @Ip() ip: string, @Headers('user-agent') userAgent?: string) {
    return this.requests.submit(ctx, dto, { ip, userAgent });
  }

  @Get('requests')
  @RequirePermission('leave.view')
  list(@Auth() ctx: RequestContext, @Query() { employeeId }: LeaveListDto, @Ip() ip: string, @Headers('user-agent') userAgent?: string) {
    return this.requests.list(ctx, employeeId, { ip, userAgent });
  }

  @Get('requests/review')
  @RequirePermission('leave.review')
  review(@Auth() ctx: RequestContext) {
    return this.requests.review(ctx);
  }

  @Get('requests/:id')
  @RequirePermission('leave.view')
  get(@Auth() ctx: RequestContext, @Param('id', UuidPipe) id: string, @Ip() ip: string, @Headers('user-agent') userAgent?: string) {
    return this.requests.get(ctx, id, { ip, userAgent });
  }

  @Post('requests/:id/approve')
  @HttpCode(200)
  @RequirePermission('leave.review')
  approve(@Auth() ctx: RequestContext, @Param('id', UuidPipe) id: string, @Body() dto: ApproveLeaveDto,
    @Ip() ip: string, @Headers('user-agent') userAgent?: string) {
    return this.requests.decide(ctx, id, true, dto.comment, { ip, userAgent });
  }

  @Post('requests/:id/reject')
  @HttpCode(200)
  @RequirePermission('leave.review')
  reject(@Auth() ctx: RequestContext, @Param('id', UuidPipe) id: string, @Body() dto: LeaveReasonDto,
    @Ip() ip: string, @Headers('user-agent') userAgent?: string) {
    return this.requests.decide(ctx, id, false, dto.reason, { ip, userAgent });
  }

  @Post('requests/:id/cancel')
  @HttpCode(200)
  @RequirePermission(['leave.request', 'leave.review'])
  cancel(@Auth() ctx: RequestContext, @Param('id', UuidPipe) id: string, @Body() dto: CancelLeaveDto,
    @Ip() ip: string, @Headers('user-agent') userAgent?: string) {
    return this.requests.cancel(ctx, id, dto.reason, { ip, userAgent });
  }
}
