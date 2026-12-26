import { Body, Controller, Get, Headers, HttpCode, Ip, Param, Post, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Auth } from '../auth/jwt-auth.guard';
import { RequirePermission } from '../auth/permission.guard';
import { UuidPipe } from '../common/uuid.pipe';
import type { RequestContext } from '../database/request-context';
import { DataRequestsService } from './data-requests.service';
import { AcceptDataRequestDto, ListDataRequestsDto, RefuseDataRequestDto } from './dto/data-request.dto';

/** Demandes à traiter par les RH ou le propriétaire. */
@ApiTags('data-requests')
@Controller('data-requests')
export class DataRequestsController {
  constructor(private readonly requests: DataRequestsService) {}

  @Get()
  @RequirePermission('data_requests.manage')
  list(@Auth() ctx: RequestContext, @Query() query: ListDataRequestsDto) {
    return this.requests.list(ctx, query);
  }

  @Get('todo')
  @RequirePermission('data_requests.manage')
  todo(@Auth() ctx: RequestContext) {
    return this.requests.count(ctx);
  }

  @Post(':id/accept')
  @HttpCode(200)
  @RequirePermission('data_requests.manage')
  accept(@Auth() ctx: RequestContext, @Param('id', UuidPipe) id: string, @Body() { answer }: AcceptDataRequestDto,
    @Ip() ip: string, @Headers('user-agent') userAgent?: string) {
    return this.requests.accept(ctx, id, answer, { ip, userAgent });
  }

  @Post(':id/refuse')
  @HttpCode(200)
  @RequirePermission('data_requests.manage')
  refuse(@Auth() ctx: RequestContext, @Param('id', UuidPipe) id: string, @Body() { answer }: RefuseDataRequestDto,
    @Ip() ip: string, @Headers('user-agent') userAgent?: string) {
    return this.requests.refuse(ctx, id, answer, { ip, userAgent });
  }
}
