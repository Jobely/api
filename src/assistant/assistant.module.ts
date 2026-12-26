import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { LeaveModule } from '../leave/leave.module';
import { TimeEntriesModule } from '../time-entries/time-entries.module';
import { AssistantModel } from './assistant-model';
import { AssistantPurgeService } from './assistant-purge.service';
import { AssistantController } from './assistant.controller';
import { AssistantService } from './assistant.service';
import { CloudflareModel } from './cloudflare-model';

@Module({
  imports: [AuthModule, TimeEntriesModule, LeaveModule],
  controllers: [AssistantController],
  providers: [AssistantService, AssistantPurgeService, { provide: AssistantModel, useClass: CloudflareModel }],
})
export class AssistantModule {}
