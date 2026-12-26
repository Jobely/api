import { Body, Controller, Get, Headers, Ip, Param, Patch, Post } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Auth } from '../auth/jwt-auth.guard';
import { RequirePermission } from '../auth/permission.guard';
import { UuidPipe } from '../common/uuid.pipe';
import type { RequestContext } from '../database/request-context';
import { CreateWorkCategoryDto, UpdateWorkCategoryDto } from './dto/work-category.dto';
import { WorkCategoriesService } from './work-categories.service';

@ApiTags('work-categories')
@Controller('work-categories')
export class WorkCategoriesController {
  constructor(private readonly categories: WorkCategoriesService) {}

  /** Catégories proposées à celui qui déclare des heures, pour lui ou pour un autre. */
  @Get()
  @RequirePermission(['attendance.submit', 'attendance.review'])
  offered(@Auth() ctx: RequestContext) {
    return this.categories.offered(ctx);
  }

  /** Toutes, y compris celles qui ne sont plus proposées. */
  @Get('all')
  @RequirePermission('projects.manage')
  all(@Auth() ctx: RequestContext, @Ip() ip: string, @Headers('user-agent') userAgent?: string) {
    return this.categories.all(ctx, { ip, userAgent });
  }

  @Post()
  @RequirePermission('projects.manage')
  create(@Auth() ctx: RequestContext, @Body() dto: CreateWorkCategoryDto, @Ip() ip: string, @Headers('user-agent') userAgent?: string) {
    return this.categories.create(ctx, dto, { ip, userAgent });
  }

  @Patch(':id')
  @RequirePermission('projects.manage')
  update(@Auth() ctx: RequestContext, @Param('id', UuidPipe) id: string, @Body() dto: UpdateWorkCategoryDto,
    @Ip() ip: string, @Headers('user-agent') userAgent?: string) {
    return this.categories.update(ctx, id, dto, { ip, userAgent });
  }
}
