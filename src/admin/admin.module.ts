import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { AdminAccountsService } from './admin-accounts.service';
import { AdminAssistantService } from './admin-assistant.service';
import { AdminAuthService } from './admin-auth.service';
import { AdminCatalogService } from './admin-catalog.service';
import { AdminAccountsController, AdminAssistantController, AdminAuthController, AdminCatalogController } from './admin.controller';
import { AdminGuard } from './admin.guard';

@Module({
  imports: [AuthModule],
  controllers: [AdminAuthController, AdminAccountsController, AdminAssistantController, AdminCatalogController],
  providers: [AdminAuthService, AdminAccountsService, AdminAssistantService, AdminCatalogService, AdminGuard],
})
export class AdminModule {}
