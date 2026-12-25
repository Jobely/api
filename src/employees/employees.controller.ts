import { Body, Controller, Get, Headers, HttpCode, Ip, Param, Patch, Post, Put, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Auth } from '../auth/jwt-auth.guard';
import { RequirePermission } from '../auth/permission.guard';
import { UuidPipe } from '../common/uuid.pipe';
import type { RequestContext } from '../database/request-context';
import { CreateEmployeeDto } from './dto/create-employee.dto';
import { ListEmployeesDto } from './dto/list-employees.dto';
import { ArchiveEmployeeDto, SetManagerDto, UpdateEmployeeDto } from './dto/update-employee.dto';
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

  @Post()
  @RequirePermission('employees.create')
  create(@Auth() ctx: RequestContext, @Body() dto: CreateEmployeeDto, @Ip() ip: string, @Headers('user-agent') userAgent?: string) {
    return this.employees.create(ctx, dto, { ip, userAgent });
  }

  @Get(':id')
  @RequirePermission('employees.view')
  get(@Auth() ctx: RequestContext, @Param('id', UuidPipe) id: string, @Ip() ip: string, @Headers('user-agent') userAgent?: string) {
    return this.employees.get(ctx, id, { ip, userAgent });
  }

  @Patch(':id')
  @RequirePermission('employees.update')
  update(@Auth() ctx: RequestContext, @Param('id', UuidPipe) id: string, @Body() dto: UpdateEmployeeDto,
    @Ip() ip: string, @Headers('user-agent') userAgent?: string) {
    return this.employees.update(ctx, id, dto, { ip, userAgent });
  }

  @Put(':id/manager')
  @RequirePermission('organization.manage')
  setManager(@Auth() ctx: RequestContext, @Param('id', UuidPipe) id: string, @Body() dto: SetManagerDto,
    @Ip() ip: string, @Headers('user-agent') userAgent?: string) {
    return this.employees.setManager(ctx, id, dto.managerId, { ip, userAgent });
  }

  @Get(':id/departure')
  @RequirePermission('employees.archive')
  departure(@Auth() ctx: RequestContext, @Param('id', UuidPipe) id: string, @Query() dto: ArchiveEmployeeDto,
    @Ip() ip: string, @Headers('user-agent') userAgent?: string) {
    return this.employees.departure(ctx, id, dto.leftOn, { ip, userAgent });
  }

  @Post(':id/archive')
  @HttpCode(200)
  @RequirePermission('employees.archive')
  archive(@Auth() ctx: RequestContext, @Param('id', UuidPipe) id: string, @Body() dto: ArchiveEmployeeDto,
    @Ip() ip: string, @Headers('user-agent') userAgent?: string) {
    return this.employees.archive(ctx, id, dto.leftOn, { ip, userAgent });
  }

  @Post(':id/restore')
  @HttpCode(200)
  @RequirePermission('employees.archive')
  restore(@Auth() ctx: RequestContext, @Param('id', UuidPipe) id: string,
    @Ip() ip: string, @Headers('user-agent') userAgent?: string) {
    return this.employees.restore(ctx, id, { ip, userAgent });
  }
}
