import { Module } from '@nestjs/common';
import { EmailModule } from '../email/email.module';
import { RemindersService } from './reminders.service';

@Module({ imports: [EmailModule], providers: [RemindersService] })
export class RemindersModule {}
