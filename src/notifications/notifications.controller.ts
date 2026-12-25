import { Body, Controller, Get, HttpCode, Param, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Auth, JwtAuthGuard } from '../auth/jwt-auth.guard';
import type { RequestContext } from '../database/request-context';
import { ListNotificationsDto, NotificationParam, ReadAllDto } from './dto/notification.dto';
import { NotificationsService } from './notifications.service';

/** Aucun droit particulier : chacun lit et marque les siennes. */
@ApiTags('notifications')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('notifications')
export class NotificationsController {
  constructor(private readonly notifications: NotificationsService) {}

  @Get()
  list(@Auth() ctx: RequestContext, @Query() q: ListNotificationsDto) {
    return this.notifications.list(ctx, q);
  }

  @Get('unread')
  count(@Auth() ctx: RequestContext) {
    return this.notifications.count(ctx);
  }

  @Post('read-all')
  @HttpCode(200)
  readAll(@Auth() ctx: RequestContext, @Body() { lastId }: ReadAllDto) {
    return this.notifications.readAll(ctx, lastId);
  }

  @Post(':id/read')
  @HttpCode(200)
  read(@Auth() ctx: RequestContext, @Param() { id }: NotificationParam) {
    return this.notifications.read(ctx, id);
  }
}
