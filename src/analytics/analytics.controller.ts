import { Controller, Get, Header, Headers, Ip, Query } from '@nestjs/common';
import { ApiProduces, ApiTags } from '@nestjs/swagger';
import { Auth } from '../auth/jwt-auth.guard';
import { RequirePermission } from '../auth/permission.guard';
import { download } from '../common/download';
import type { RequestContext } from '../database/request-context';
import { AnalyticsService } from './analytics.service';
import { AnalyticsExportQuery, AnalyticsQuery } from './dto/analytics.dto';

@ApiTags('analytics')
@Controller('analytics')
export class AnalyticsController {
  constructor(private readonly analytics: AnalyticsService) {}

  /** Heures et absences additionnées par mois, personne, groupe et activité : seulement ce que l'on peut déjà lire en détail. */
  @Get()
  @RequirePermission(['attendance.review', 'leave.review'])
  get(@Auth() ctx: RequestContext, @Query() query: AnalyticsQuery) {
    return this.analytics.get(ctx, query);
  }

  /** CSV : une ligne par personne et par mois. */
  @Get('export')
  @ApiProduces('text/csv')
  @Header('Cache-Control', 'no-store')
  @RequirePermission('reports.export')
  async export(@Auth() ctx: RequestContext, @Query() query: AnalyticsExportQuery, @Ip() ip: string, @Headers('user-agent') userAgent?: string) {
    return download(await this.analytics.export(ctx, query, { ip, userAgent }));
  }
}
