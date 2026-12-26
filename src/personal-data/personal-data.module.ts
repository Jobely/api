import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { EmployeesModule } from '../employees/employees.module';
import { PayrollModule } from '../payroll/payroll.module';
import { DataExportService } from './data-export.service';
import { DataRequestsController } from './data-requests.controller';
import { DataRequestsService } from './data-requests.service';
import { MyDataController } from './my-data.controller';

@Module({
  imports: [AuthModule, EmployeesModule, PayrollModule],
  controllers: [MyDataController, DataRequestsController],
  providers: [DataExportService, DataRequestsService],
})
export class PersonalDataModule {}
