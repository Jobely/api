import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { CompensationController } from './compensation.controller';
import { CompensationService } from './compensation.service';
import { ContributionController } from './contribution.controller';
import { ContributionService } from './contribution.service';
import { PayMonthController } from './pay-month.controller';
import { PayMonthService } from './pay-month.service';
import { PaySources } from './pay-sources';
import { PayrollCrypto } from './payroll-crypto';

@Module({ imports: [AuthModule], controllers: [CompensationController, ContributionController, PayMonthController], providers: [CompensationService, ContributionService, PayMonthService, PaySources, PayrollCrypto] })
export class PayrollModule {}
