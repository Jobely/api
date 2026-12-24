import { Module } from '@nestjs/common';
import { AdminAuthService } from './admin-auth.service';
import { AdminCatalogService } from './admin-catalog.service';
import { AdminAuthController, AdminCatalogController } from './admin.controller';
import { AdminGuard } from './admin.guard';

@Module({ controllers: [AdminAuthController, AdminCatalogController], providers: [AdminAuthService, AdminCatalogService, AdminGuard] })
export class AdminModule {}
