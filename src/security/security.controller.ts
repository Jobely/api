import { Body, Controller, Delete, Get, Header, Headers, HttpCode, Ip, Param, Post, Put, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Auth, JwtAuthGuard } from '../auth/jwt-auth.guard';
import { MfaService } from '../auth/mfa.service';
import { UuidPipe } from '../common/uuid.pipe';
import type { RequestContext } from '../database/request-context';
import { CompanySecurityService } from './company-security.service';
import { DevicesService } from './devices.service';
import { ConfirmMfaDto, SecondFactorDto, SecurityPolicyDto } from './dto/security.dto';

/** Sécurité de son propre compte. Activer, retirer ou renouveler exige le mot de passe confirmé depuis moins de 10 minutes. */
@ApiTags('security')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('me')
export class AccountSecurityController {
  constructor(private readonly mfa: MfaService, private readonly devices: DevicesService) {}

  @Post('mfa/setup')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  setup(@Auth() ctx: RequestContext) {
    return this.mfa.setup(ctx);
  }

  @Post('mfa/confirm')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  confirm(@Auth() ctx: RequestContext, @Body() dto: ConfirmMfaDto, @Ip() ip: string, @Headers('user-agent') userAgent?: string) {
    return this.mfa.confirm(ctx, dto.code, { ip, userAgent });
  }

  @Post('mfa/disable')
  @HttpCode(204)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  async disable(@Auth() ctx: RequestContext, @Body() dto: SecondFactorDto, @Ip() ip: string,
    @Headers('user-agent') userAgent?: string, @Headers('x-device-label') deviceLabel?: string): Promise<void> {
    await this.mfa.disable(ctx, dto.code, { ip, userAgent, deviceLabel });
  }

  @Post('mfa/recovery-codes')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  renew(@Auth() ctx: RequestContext, @Body() dto: SecondFactorDto, @Ip() ip: string,
    @Headers('user-agent') userAgent?: string, @Headers('x-device-label') deviceLabel?: string) {
    return this.mfa.renewRecoveryCodes(ctx, dto.code, { ip, userAgent, deviceLabel });
  }

  @Get('devices')
  list(@Auth() ctx: RequestContext) {
    return this.devices.list(ctx);
  }

  @Delete('devices')
  @HttpCode(204)
  async disconnectOthers(@Auth() ctx: RequestContext, @Ip() ip: string, @Headers('user-agent') userAgent?: string): Promise<void> {
    await this.devices.disconnectOthers(ctx, { ip, userAgent });
  }

  @Delete('devices/:id')
  @HttpCode(204)
  async disconnect(@Auth() ctx: RequestContext, @Param('id', UuidPipe) id: string, @Ip() ip: string, @Headers('user-agent') userAgent?: string): Promise<void> {
    await this.devices.disconnect(ctx, id, { ip, userAgent });
  }
}

/** Réservé au propriétaire (vérifié par le service). */
@ApiTags('security')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('security')
export class CompanySecurityController {
  constructor(private readonly security: CompanySecurityService) {}

  @Get()
  get(@Auth() ctx: RequestContext, @Ip() ip: string, @Headers('user-agent') userAgent?: string) {
    return this.security.get(ctx, { ip, userAgent });
  }

  @Put()
  setPolicy(@Auth() ctx: RequestContext, @Body() dto: SecurityPolicyDto, @Ip() ip: string, @Headers('user-agent') userAgent?: string) {
    return this.security.setPolicy(ctx, dto.mfaRequired, { ip, userAgent });
  }

  @Post('employees/:id/mfa-reset')
  @HttpCode(204)
  async reset(@Auth() ctx: RequestContext, @Param('id', UuidPipe) id: string, @Ip() ip: string, @Headers('user-agent') userAgent?: string): Promise<void> {
    await this.security.resetEmployee(ctx, id, { ip, userAgent });
  }
}
