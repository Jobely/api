import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { TimeEntriesController } from './time-entries.controller';
import { TimeEntriesService } from './time-entries.service';
import { WorkCategoriesController } from './work-categories.controller';
import { WorkCategoriesService } from './work-categories.service';

@Module({
  imports: [AuthModule],
  controllers: [TimeEntriesController, WorkCategoriesController],
  providers: [TimeEntriesService, WorkCategoriesService],
  exports: [TimeEntriesService],
})
export class TimeEntriesModule {}
