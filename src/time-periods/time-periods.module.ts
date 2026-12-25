import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { TimePeriodsController } from './time-periods.controller';
import { TimePeriodsService } from './time-periods.service';

@Module({ imports: [AuthModule], controllers: [TimePeriodsController], providers: [TimePeriodsService] })
export class TimePeriodsModule {}
