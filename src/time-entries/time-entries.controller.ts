import { Body, Controller, Get, Headers, HttpCode, Ip, Param, Post, Put, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Auth } from '../auth/jwt-auth.guard';
import { RequirePermission } from '../auth/permission.guard';
import { UuidPipe } from '../common/uuid.pipe';
import type { RequestContext } from '../database/request-context';
import { CancelTimeEntryDto, ConfirmTimeEntryDto, CorrectTimeEntryDto, DeclareTimeEntryDto, ListTimeEntriesDto, ReviewListDto } from './dto/time-entry.dto';
import { TimeEntriesService } from './time-entries.service';

@ApiTags('time-entries')
@Controller('time-entries')
export class TimeEntriesController {
  constructor(private readonly entries: TimeEntriesService) {}

  @Get()
  @RequirePermission('attendance.view')
  list(@Auth() ctx: RequestContext, @Query() query: ListTimeEntriesDto, @Ip() ip: string, @Headers('user-agent') userAgent?: string) {
    return this.entries.list(ctx, query, { ip, userAgent });
  }

  /** Ce qui attend l'utilisateur : ses réponses à donner et les heures qu'il doit contrôler. */
  @Get('todo')
  @RequirePermission('attendance.view')
  todo(@Auth() ctx: RequestContext) {
    return this.entries.todo(ctx);
  }

  @Get('review')
  @RequirePermission('attendance.review')
  review(@Auth() ctx: RequestContext, @Query() query: ReviewListDto) {
    return this.entries.reviewList(ctx, query);
  }

  @Get(':id')
  @RequirePermission('attendance.view')
  get(@Auth() ctx: RequestContext, @Param('id', UuidPipe) id: string, @Ip() ip: string, @Headers('user-agent') userAgent?: string) {
    return this.entries.get(ctx, id, { ip, userAgent });
  }

  // Ses propres heures : attendance.submit. Celles d'un autre : attendance.review sur ce collaborateur.
  @Post()
  @RequirePermission(['attendance.submit', 'attendance.review'])
  declare(@Auth() ctx: RequestContext, @Body() dto: DeclareTimeEntryDto, @Ip() ip: string, @Headers('user-agent') userAgent?: string) {
    return this.entries.declare(ctx, dto, { ip, userAgent });
  }

  @Put(':id')
  @RequirePermission(['attendance.submit', 'attendance.review'])
  correct(@Auth() ctx: RequestContext, @Param('id', UuidPipe) id: string, @Body() dto: CorrectTimeEntryDto,
    @Ip() ip: string, @Headers('user-agent') userAgent?: string) {
    return this.entries.correct(ctx, id, dto, { ip, userAgent });
  }

  @Post(':id/cancel')
  @HttpCode(200)
  @RequirePermission(['attendance.submit', 'attendance.review'])
  cancel(@Auth() ctx: RequestContext, @Param('id', UuidPipe) id: string, @Body() dto: CancelTimeEntryDto,
    @Ip() ip: string, @Headers('user-agent') userAgent?: string) {
    return this.entries.cancel(ctx, id, dto, { ip, userAgent });
  }

  /** Réponse à une contestation : le collaborateur maintient ses heures, avec une explication. */
  @Post(':id/maintain')
  @HttpCode(200)
  @RequirePermission(['attendance.submit', 'attendance.review'])
  maintain(@Auth() ctx: RequestContext, @Param('id', UuidPipe) id: string, @Body() dto: CancelTimeEntryDto,
    @Ip() ip: string, @Headers('user-agent') userAgent?: string) {
    return this.entries.maintain(ctx, id, dto, { ip, userAgent });
  }

  @Post(':id/confirm')
  @HttpCode(200)
  @RequirePermission('attendance.approve')
  confirm(@Auth() ctx: RequestContext, @Param('id', UuidPipe) id: string, @Body() dto: ConfirmTimeEntryDto,
    @Ip() ip: string, @Headers('user-agent') userAgent?: string) {
    return this.entries.review(ctx, id, 'confirmed', dto, { ip, userAgent });
  }

  /** Désaccord : le collaborateur corrige ou maintient. */
  @Post(':id/contest')
  @HttpCode(200)
  @RequirePermission('attendance.contest')
  contest(@Auth() ctx: RequestContext, @Param('id', UuidPipe) id: string, @Body() dto: CancelTimeEntryDto,
    @Ip() ip: string, @Headers('user-agent') userAgent?: string) {
    return this.entries.review(ctx, id, 'disputed', dto, { ip, userAgent });
  }

  /** Erreur à rectifier ; rouvre aussi des heures déjà confirmées. */
  @Post(':id/request-correction')
  @HttpCode(200)
  @RequirePermission('attendance.contest')
  requestCorrection(@Auth() ctx: RequestContext, @Param('id', UuidPipe) id: string, @Body() dto: CancelTimeEntryDto,
    @Ip() ip: string, @Headers('user-agent') userAgent?: string) {
    return this.entries.review(ctx, id, 'correction_requested', dto, { ip, userAgent });
  }
}
