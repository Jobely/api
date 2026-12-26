import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { CompensationController } from './compensation.controller';
import { CompensationService } from './compensation.service';
import { ContributionController } from './contribution.controller';
import { ContributionService } from './contribution.service';
import { PayDocumentService } from './pay-document.service';
import { PayMonthController } from './pay-month.controller';
import { PayMonthService } from './pay-month.service';
import { PaySources } from './pay-sources';
import { PayoutController } from './payout.controller';
import { PayoutService } from './payout.service';
import { PayoutStore } from './payouts';
import { PayrollCrypto } from './payroll-crypto';
import { PayrollScope } from './payroll-scope';

@Module({
  imports: [AuthModule],
  controllers: [CompensationController, ContributionController, PayMonthController, PayoutController],
  providers: [CompensationService, ContributionService, PayDocumentService, PayMonthService, PaySources, PayoutService, PayoutStore, PayrollCrypto, PayrollScope],
  exports: [PayMonthService],
})
export class PayrollModule {}
