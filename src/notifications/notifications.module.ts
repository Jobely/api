import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { FcmPushSender } from './fcm-push-sender';
import { NotificationPurgeService } from './notification-purge.service';
import { NotificationsController } from './notifications.controller';
import { NotificationsService } from './notifications.service';
import { PushSender } from './push-sender';
import { PushService } from './push.service';

@Module({
  imports: [AuthModule],
  controllers: [NotificationsController],
  providers: [NotificationsService, NotificationPurgeService, PushService, { provide: PushSender, useClass: FcmPushSender }],
})
export class NotificationsModule {}
