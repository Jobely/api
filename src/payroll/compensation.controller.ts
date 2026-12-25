import { Body, Controller, Get, Headers, HttpCode, Ip, Param, Post } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Auth } from '../auth/jwt-auth.guard';
import { RequirePermission } from '../auth/permission.guard';
import { UuidPipe } from '../common/uuid.pipe';
import type { RequestContext } from '../database/request-context';
import { CompensationService } from './compensation.service';
import { ChangeCompensationDto, CreateCompensationDto, EndCompensationDto } from './dto/compensation.dto';

@ApiTags('payroll')
@Controller('payroll/compensations')
export class CompensationController {
  constructor(private readonly compensations: CompensationService) {}

  @Get()
  @RequirePermission('payroll.estimate.view')
  list(@Auth() ctx: RequestContext) {
    return this.compensations.list(ctx);
  }

  @Get(':employeeId')
  @RequirePermission('payroll.estimate.view')
  get(@Auth() ctx: RequestContext, @Param('employeeId', UuidPipe) employeeId: string, @Ip() ip: string, @Headers('user-agent') userAgent?: string) {
    return this.compensations.get(ctx, employeeId, { ip, userAgent });
  }

  @Post(':employeeId')
  @RequirePermission('compensation.configure')
  create(@Auth() ctx: RequestContext, @Param('employeeId', UuidPipe) employeeId: string, @Body() dto: CreateCompensationDto,
    @Ip() ip: string, @Headers('user-agent') userAgent?: string) {
    return this.compensations.create(ctx, employeeId, dto, { ip, userAgent });
  }

  @Post(':employeeId/:id/changes')
  @RequirePermission('compensation.configure')
  change(@Auth() ctx: RequestContext, @Param('employeeId', UuidPipe) employeeId: string, @Param('id', UuidPipe) id: string,
    @Body() dto: ChangeCompensationDto, @Ip() ip: string, @Headers('user-agent') userAgent?: string) {
    return this.compensations.change(ctx, employeeId, id, dto, { ip, userAgent });
  }

  @Post(':employeeId/:id/end')
  @HttpCode(200)
  @RequirePermission('compensation.configure')
  end(@Auth() ctx: RequestContext, @Param('employeeId', UuidPipe) employeeId: string, @Param('id', UuidPipe) id: string,
    @Body() dto: EndCompensationDto, @Ip() ip: string, @Headers('user-agent') userAgent?: string) {
    return this.compensations.end(ctx, employeeId, id, dto.endedOn, { ip, userAgent });
  }
}
