import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { CompanySecurityService } from './company-security.service';
import { DevicesService } from './devices.service';
import { AccountSecurityController, CompanySecurityController } from './security.controller';

@Module({ imports: [AuthModule], controllers: [AccountSecurityController, CompanySecurityController], providers: [DevicesService, CompanySecurityService] })
export class SecurityModule {}
