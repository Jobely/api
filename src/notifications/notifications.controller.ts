import { Body, Controller, Get, HttpCode, Param, Post, Put, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Auth, JwtAuthGuard } from '../auth/jwt-auth.guard';
import type { RequestContext } from '../database/request-context';
import { ListNotificationsDto, NotificationParam, PreferencesDto, ReadAllDto, RegisterDeviceDto } from './dto/notification.dto';
import { NotificationPreferencesService } from './notification-preferences.service';
import { NotificationsService } from './notifications.service';
import { PushService } from './push.service';

/** Aucun droit particulier : chacun lit et marque les siennes. */
@ApiTags('notifications')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('notifications')
export class NotificationsController {
  constructor(
    private readonly notifications: NotificationsService, private readonly preferences: NotificationPreferencesService, private readonly push: PushService,
  ) {}

  @Get()
  list(@Auth() ctx: RequestContext, @Query() q: ListNotificationsDto) {
    return this.notifications.list(ctx, q);
  }

  @Get('unread')
  count(@Auth() ctx: RequestContext) {
    return this.notifications.count(ctx);
  }

  /** Catégories qui font sonner ses téléphones ; tout reste visible dans l'application. */
  @Get('preferences')
  getPreferences(@Auth() ctx: RequestContext) {
    return this.preferences.get(ctx);
  }

  @Put('preferences')
  setPreferences(@Auth() ctx: RequestContext, @Body() dto: PreferencesDto) {
    return this.preferences.set(ctx, dto);
  }

  /** Ce téléphone recevra les notifications jusqu'à la fin de cette connexion. */
  @Put('device')
  device(@Auth() ctx: RequestContext, @Body() dto: RegisterDeviceDto) {
    return this.push.register(ctx, dto);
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
