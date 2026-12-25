import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { CompensationController } from './compensation.controller';
import { CompensationService } from './compensation.service';
import { PayrollCrypto } from './payroll-crypto';

@Module({ imports: [AuthModule], controllers: [CompensationController], providers: [CompensationService, PayrollCrypto] })
export class PayrollModule {}
