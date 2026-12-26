import { Body, Controller, Get, Headers, Ip, Param, Post, Put } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Auth } from '../auth/jwt-auth.guard';
import { RequirePermission } from '../auth/permission.guard';
import { UuidPipe } from '../common/uuid.pipe';
import type { RequestContext } from '../database/request-context';
import { SaveRoleTypeDto, SetRolesDto, SetRoleTypeActiveDto } from './dto/roles.dto';
import { RolesService } from './roles.service';

@ApiTags('roles')
@Controller('roles')
export class RolesController {
  constructor(private readonly roles: RolesService) {}

  @Get()
  @RequirePermission('roles.assign')
  list(@Auth() ctx: RequestContext) {
    return this.roles.list(ctx);
  }

  @Post()
  @RequirePermission('roles.manage')
  create(@Auth() ctx: RequestContext, @Body() dto: SaveRoleTypeDto, @Ip() ip: string, @Headers('user-agent') userAgent?: string) {
    return this.roles.create(ctx, dto, { ip, userAgent });
  }

  @Put('employees/:id')
  @RequirePermission('roles.assign')
  set(@Auth() ctx: RequestContext, @Param('id', UuidPipe) id: string, @Body() dto: SetRolesDto,
    @Ip() ip: string, @Headers('user-agent') userAgent?: string) {
    return this.roles.set(ctx, id, dto, { ip, userAgent });
  }

  @Put(':id')
  @RequirePermission('roles.manage')
  update(@Auth() ctx: RequestContext, @Param('id', UuidPipe) id: string, @Body() dto: SaveRoleTypeDto,
    @Ip() ip: string, @Headers('user-agent') userAgent?: string) {
    return this.roles.update(ctx, id, dto, { ip, userAgent });
  }

  @Put(':id/active')
  @RequirePermission('roles.manage')
  setActive(@Auth() ctx: RequestContext, @Param('id', UuidPipe) id: string, @Body() dto: SetRoleTypeActiveDto,
    @Ip() ip: string, @Headers('user-agent') userAgent?: string) {
    return this.roles.setActive(ctx, id, dto.active, { ip, userAgent });
  }
}
