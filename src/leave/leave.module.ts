import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { LeaveBalancesService } from './leave-balances.service';
import { LeaveController } from './leave.controller';
import { LeaveCreditService } from './leave-credit.service';
import { LeaveSetupService } from './leave-setup.service';

@Module({ imports: [AuthModule], controllers: [LeaveController], providers: [LeaveSetupService, LeaveBalancesService, LeaveCreditService] })
export class LeaveModule {}
