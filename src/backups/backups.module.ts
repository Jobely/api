import { Module } from '@nestjs/common';
import { EmailModule } from '../email/email.module';
import { BackupWatchService } from './backup-watch.service';

@Module({ imports: [EmailModule], providers: [BackupWatchService] })
export class BackupsModule {}
