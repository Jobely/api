import { Body, Controller, Get, Headers, HttpCode, Ip, Param, Post, Put } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Auth } from '../auth/jwt-auth.guard';
import { RequirePermission } from '../auth/permission.guard';
import { UuidPipe } from '../common/uuid.pipe';
import type { RequestContext } from '../database/request-context';
import { SaveGroupDto } from './dto/group.dto';
import { GroupsService } from './groups.service';

@ApiTags('groups')
@Controller('groups')
export class GroupsController {
  constructor(private readonly groups: GroupsService) {}

  @Get()
  @RequirePermission(['organization.manage', 'roles.assign'])
  list(@Auth() ctx: RequestContext, @Ip() ip: string, @Headers('user-agent') userAgent?: string) {
    return this.groups.list(ctx, { ip, userAgent });
  }

  @Post()
  @RequirePermission('organization.manage')
  create(@Auth() ctx: RequestContext, @Body() dto: SaveGroupDto, @Ip() ip: string, @Headers('user-agent') userAgent?: string) {
    return this.groups.create(ctx, dto, { ip, userAgent });
  }

  @Put(':id')
  @RequirePermission('organization.manage')
  update(@Auth() ctx: RequestContext, @Param('id', UuidPipe) id: string, @Body() dto: SaveGroupDto,
    @Ip() ip: string, @Headers('user-agent') userAgent?: string) {
    return this.groups.update(ctx, id, dto, { ip, userAgent });
  }

  @Post(':id/archive')
  @HttpCode(200)
  @RequirePermission('organization.manage')
  archive(@Auth() ctx: RequestContext, @Param('id', UuidPipe) id: string, @Ip() ip: string, @Headers('user-agent') userAgent?: string) {
    return this.groups.archive(ctx, id, { ip, userAgent });
  }
}
