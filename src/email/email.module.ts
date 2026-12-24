import { Module } from '@nestjs/common';
import { BrevoEmailSender } from './brevo-email-sender';
import { EmailSender } from './email-sender';

@Module({ providers: [{ provide: EmailSender, useClass: BrevoEmailSender }], exports: [EmailSender] })
export class EmailModule {}
