import { Body, Controller, Get, Headers, Ip, Param, Put } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Auth } from '../auth/jwt-auth.guard';
import { RequirePermission } from '../auth/permission.guard';
import { UuidPipe } from '../common/uuid.pipe';
import type { RequestContext } from '../database/request-context';
import { SetRolesDto } from './dto/roles.dto';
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

  @Put('employees/:id')
  @RequirePermission('roles.assign')
  set(@Auth() ctx: RequestContext, @Param('id', UuidPipe) id: string, @Body() dto: SetRolesDto,
    @Ip() ip: string, @Headers('user-agent') userAgent?: string) {
    return this.roles.set(ctx, id, dto.roles, { ip, userAgent });
  }
}
