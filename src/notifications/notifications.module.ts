import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { NotificationPurgeService } from './notification-purge.service';
import { NotificationsController } from './notifications.controller';
import { NotificationsService } from './notifications.service';

@Module({ imports: [AuthModule], controllers: [NotificationsController], providers: [NotificationsService, NotificationPurgeService] })
export class NotificationsModule {}
