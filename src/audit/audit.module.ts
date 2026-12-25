import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { AuditJournalService } from './audit-journal.service';
import { AuditController } from './audit.controller';

@Module({ imports: [AuthModule], controllers: [AuditController], providers: [AuditJournalService] })
export class AuditModule {}
