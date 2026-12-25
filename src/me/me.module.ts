import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { EmailModule } from '../email/email.module';
import { AccountEmailService } from './account-email.service';
import { MeController } from './me.controller';
import { MeService } from './me.service';

@Module({ imports: [AuthModule, EmailModule], controllers: [MeController], providers: [MeService, AccountEmailService] })
export class MeModule {}
