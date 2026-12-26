import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { EmailModule } from '../email/email.module';
import { AccountDeletionService } from './account-deletion.service';
import { OwnDeletionController, PublicDeletionController } from './account-deletion.controller';
import { CompanyPurgeService } from './company-purge.service';

@Module({ imports: [AuthModule, EmailModule], controllers: [OwnDeletionController, PublicDeletionController], providers: [AccountDeletionService, CompanyPurgeService] })
export class AccountDeletionModule {}
