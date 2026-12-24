import { Controller, Get, Headers, Ip, Param, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Auth } from '../auth/jwt-auth.guard';
import { RequirePermission } from '../auth/permission.guard';
import { UuidPipe } from '../common/uuid.pipe';
import type { RequestContext } from '../database/request-context';
import { ListEmployeesDto } from './dto/list-employees.dto';
import { EmployeesService } from './employees.service';

@ApiTags('employees')
@Controller('employees')
export class EmployeesController {
  constructor(private readonly employees: EmployeesService) {}

  @Get()
  @RequirePermission('employees.view')
  list(@Auth() ctx: RequestContext, @Query() query: ListEmployeesDto) {
    return this.employees.list(ctx, query);
  }

  @Get(':id')
  @RequirePermission('employees.view')
  get(@Auth() ctx: RequestContext, @Param('id', UuidPipe) id: string, @Ip() ip: string, @Headers('user-agent') userAgent?: string) {
    return this.employees.get(ctx, id, { ip, userAgent });
  }
}
