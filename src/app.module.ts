import { Module } from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { AccountDeletionModule } from './account-deletion/account-deletion.module';
import { AdminModule } from './admin/admin.module';
import { AnalyticsModule } from './analytics/analytics.module';
import { AssistantModule } from './assistant/assistant.module';
import { AuditModule } from './audit/audit.module';
import { BackupsModule } from './backups/backups.module';
import { AuthModule } from './auth/auth.module';
import { UnexpectedErrorFilter } from './common/unexpected-error.filter';
import { APP_ENV, ConfigModule } from './config/config.module';
import type { AppEnv } from './config/env';
import { DatabaseModule } from './database/database.module';
import { EmployeesModule } from './employees/employees.module';
import { GroupsModule } from './groups/groups.module';
import { HealthController } from './health/health.controller';
import { LegalController } from './legal/legal.controller';
import { InvitationsModule } from './invitations/invitations.module';
import { LeaveModule } from './leave/leave.module';
import { MeModule } from './me/me.module';
import { NotificationsModule } from './notifications/notifications.module';
import { PayrollModule } from './payroll/payroll.module';
import { PersonalDataModule } from './personal-data/personal-data.module';
import { ReferenceController } from './reference/reference.controller';
import { RemindersModule } from './reminders/reminders.module';
import { RolesModule } from './roles/roles.module';
import { SecurityModule } from './security/security.module';
import { SubscriptionModule } from './subscription/subscription.module';
import { TimeEntriesModule } from './time-entries/time-entries.module';
import { TimePeriodsModule } from './time-periods/time-periods.module';

@Module({
  imports: [
    ConfigModule,
    DatabaseModule,
    ThrottlerModule.forRootAsync({
      inject: [APP_ENV],
      useFactory: (env: AppEnv) => ({
        throttlers: [{ ttl: 60_000, limit: 120 }],
        skipIf: () => env.throttleDisabled,
      }),
    }),
    AuthModule,
    MeModule,
    AccountDeletionModule,
    SecurityModule,
    AuditModule,
    EmployeesModule,
    InvitationsModule,
    AdminModule,
    SubscriptionModule,
    TimeEntriesModule,
    TimePeriodsModule,
    LeaveModule,
    AnalyticsModule,
    GroupsModule,
    RolesModule,
    PayrollModule,
    PersonalDataModule,
    AssistantModule,
    RemindersModule,
    NotificationsModule,
    BackupsModule,
  ],
  controllers: [HealthController, LegalController, ReferenceController],
  providers: [{ provide: APP_GUARD, useClass: ThrottlerGuard }, { provide: APP_FILTER, useClass: UnexpectedErrorFilter }],
})
export class AppModule {}
