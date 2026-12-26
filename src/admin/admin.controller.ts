import { Body, Controller, Delete, Get, Headers, HttpCode, Ip, Param, Patch, Post, Put } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { UuidPipe } from '../common/uuid.pipe';
import { AdminAccountsService } from './admin-accounts.service';
import { AdminAssistantService } from './admin-assistant.service';
import { AdminAuthService, AdminContext } from './admin-auth.service';
import { AdminCatalogService } from './admin-catalog.service';
import { Admin, RequireAdmin } from './admin.guard';
import {
  AdminLoginDto, CreatePlanDto, CreateRegionDto, ResetMfaDto, SetEntitlementDto, SetPriceDto, UpdatePlanDto, UpdateRegionDto, UpdateSettingsDto,
} from './dto/admin.dto';

@ApiTags('admin')
@Controller('admin/auth')
export class AdminAuthController {
  constructor(private readonly auth: AdminAuthService) {}

  @Post('login')
  @HttpCode(200)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  login(@Body() dto: AdminLoginDto, @Ip() ip: string, @Headers('user-agent') userAgent?: string) {
    return this.auth.login(dto, { ip, userAgent });
  }

  @Post('logout')
  @HttpCode(204)
  @RequireAdmin()
  async logout(@Admin() admin: AdminContext): Promise<void> {
    await this.auth.logout(admin);
  }
}

@ApiTags('admin')
@RequireAdmin()
@Controller('admin/accounts')
export class AdminAccountsController {
  constructor(private readonly accounts: AdminAccountsService) {}

  @Post('mfa-reset')
  @HttpCode(204)
  async resetMfa(@Admin() admin: AdminContext, @Body() dto: ResetMfaDto): Promise<void> {
    await this.accounts.resetMfa(admin, dto);
  }
}

@ApiTags('admin')
@RequireAdmin()
@Controller('admin/assistant')
export class AdminAssistantController {
  constructor(private readonly assistant: AdminAssistantService) {}

  @Get('usage') usage() { return this.assistant.usage(); }
}

@ApiTags('admin')
@RequireAdmin()
@Controller('admin')
export class AdminCatalogController {
  constructor(private readonly catalog: AdminCatalogService) {}

  @Get('plans') plans() { return this.catalog.listPlans(); }
  @Get('entitlements') entitlements() { return this.catalog.listEntitlements(); }
  @Get('currencies') currencies() { return this.catalog.listCurrencies(); }
  @Get('regions') regions() { return this.catalog.listRegions(); }
  @Get('settings') settings() { return this.catalog.getSettings(); }

  @Post('plans')
  createPlan(@Admin() admin: AdminContext, @Body() dto: CreatePlanDto) { return this.catalog.createPlan(admin, dto); }

  @Patch('plans/:id')
  updatePlan(@Admin() admin: AdminContext, @Param('id', UuidPipe) id: string, @Body() dto: UpdatePlanDto) {
    return this.catalog.updatePlan(admin, id, dto);
  }

  @Put('plans/:id/entitlements/:key')
  setEntitlement(@Admin() admin: AdminContext, @Param('id', UuidPipe) id: string, @Param('key') key: string, @Body() dto: SetEntitlementDto) {
    return this.catalog.setEntitlement(admin, id, key, dto.value);
  }

  @Delete('plans/:id/entitlements/:key')
  unsetEntitlement(@Admin() admin: AdminContext, @Param('id', UuidPipe) id: string, @Param('key') key: string) {
    return this.catalog.unsetEntitlement(admin, id, key);
  }

  @Put('plans/:id/prices')
  setPrice(@Admin() admin: AdminContext, @Param('id', UuidPipe) id: string, @Body() dto: SetPriceDto) {
    return this.catalog.setPrice(admin, id, dto);
  }

  @Delete('plans/:id/prices/:priceId')
  removePrice(@Admin() admin: AdminContext, @Param('id', UuidPipe) id: string, @Param('priceId', UuidPipe) priceId: string) {
    return this.catalog.removePrice(admin, id, priceId);
  }

  @Post('regions')
  createRegion(@Admin() admin: AdminContext, @Body() dto: CreateRegionDto) { return this.catalog.createRegion(admin, dto); }

  @Patch('regions/:id')
  updateRegion(@Admin() admin: AdminContext, @Param('id', UuidPipe) id: string, @Body() dto: UpdateRegionDto) {
    return this.catalog.updateRegion(admin, id, dto);
  }

  /** Argent reçu mais non affecté : à rembourser ou à régulariser à la main. */
  @Get('payments/review')
  paymentsToReview() { return this.catalog.paymentsToReview(); }

  @Post('payments/review/:id/close')
  @HttpCode(204)
  async closeReview(@Admin() admin: AdminContext, @Param('id', UuidPipe) id: string): Promise<void> {
    await this.catalog.closePaymentReview(admin, id);
  }

  @Patch('settings')
  updateSettings(@Admin() admin: AdminContext, @Body() dto: UpdateSettingsDto) { return this.catalog.updateSettings(admin, dto); }
}
