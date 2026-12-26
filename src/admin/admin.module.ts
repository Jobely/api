import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { AdminAccountsService } from './admin-accounts.service';
import { AdminAssistantService } from './admin-assistant.service';
import { AdminAuthService } from './admin-auth.service';
import { AdminCatalogService } from './admin-catalog.service';
import { AdminCompaniesService } from './admin-companies.service';
import { AdminTeamService } from './admin-team.service';
import {
  AdminAccountsController, AdminAssistantController, AdminAuthController, AdminCatalogController, AdminCompaniesController, AdminTeamController,
} from './admin.controller';
import { AdminGuard } from './admin.guard';

@Module({
  imports: [AuthModule],
  controllers: [AdminAuthController, AdminAccountsController, AdminAssistantController, AdminCatalogController, AdminCompaniesController, AdminTeamController],
  providers: [AdminAuthService, AdminAccountsService, AdminAssistantService, AdminCatalogService, AdminCompaniesService, AdminTeamService, AdminGuard],
})
export class AdminModule {}
