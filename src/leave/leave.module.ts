import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { LeaveBalancesService } from './leave-balances.service';
import { LeaveController } from './leave.controller';
import { LeaveCreditService } from './leave-credit.service';
import { LeaveRequestsController } from './leave-requests.controller';
import { LeaveRequestsService } from './leave-requests.service';
import { LeaveSetupService } from './leave-setup.service';
import { LeaveYearEndService } from './leave-year-end.service';

@Module({ imports: [AuthModule], controllers: [LeaveController, LeaveRequestsController], providers: [LeaveSetupService, LeaveRequestsService, LeaveBalancesService, LeaveYearEndService, LeaveCreditService], exports: [LeaveRequestsService] })
export class LeaveModule {}
