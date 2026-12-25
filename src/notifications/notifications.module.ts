import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { FcmPushSender } from './fcm-push-sender';
import { NotificationPurgeService } from './notification-purge.service';
import { NotificationPreferencesService } from './notification-preferences.service';
import { NotificationsController } from './notifications.controller';
import { NotificationsService } from './notifications.service';
import { PushSender } from './push-sender';
import { PushService } from './push.service';
import { ReminderSettingsService } from './reminder-settings.service';
import { RemindersController } from './reminders.controller';
import { TeamRemindersService } from './team-reminders.service';

@Module({
  imports: [AuthModule],
  controllers: [RemindersController, NotificationsController],
  providers: [
    NotificationsService, NotificationPreferencesService, NotificationPurgeService, ReminderSettingsService, TeamRemindersService, PushService,
    { provide: PushSender, useClass: FcmPushSender },
  ],
})
export class NotificationsModule {}
