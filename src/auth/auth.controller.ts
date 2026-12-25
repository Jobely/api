import { Body, Controller, Headers, HttpCode, Ip, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { RequestContext } from '../database/request-context';
import { AuthService, ClientMeta } from './auth.service';
import {
  ChangePasswordDto, CompletePasswordResetDto, ConfirmPasswordDto, LoginDto, RefreshDto, RegisterCompanyDto, RequestPasswordResetDto, VerifyPasswordResetDto,
} from './dto/auth.dto';
import { Auth, JwtAuthGuard } from './jwt-auth.guard';
import { PasswordResetService } from './password-reset.service';

const meta = (ip: string, ua?: string, label?: string): ClientMeta => ({ ip, userAgent: ua, deviceLabel: label });

@ApiTags('auth')
@Controller('auth')
export class AuthController {
  constructor(private readonly auth: AuthService, private readonly reset: PasswordResetService) {}

  @Post('register-company')
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  registerCompany(@Body() dto: RegisterCompanyDto, @Ip() ip: string,
    @Headers('user-agent') ua?: string, @Headers('x-device-label') label?: string) {
    return this.auth.registerCompany(dto, meta(ip, ua, label));
  }

  @Post('login')
  @HttpCode(200)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  login(@Body() dto: LoginDto, @Ip() ip: string,
    @Headers('user-agent') ua?: string, @Headers('x-device-label') label?: string) {
    return this.auth.login(dto, meta(ip, ua, label));
  }

  @Post('refresh')
  @HttpCode(200)
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  refresh(@Body() dto: RefreshDto, @Ip() ip: string,
    @Headers('user-agent') ua?: string, @Headers('x-device-label') label?: string) {
    return this.auth.refresh(dto, meta(ip, ua, label));
  }

  /** Même réponse que l'adresse ait un compte ou non. */
  @Post('password-reset')
  @HttpCode(204)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  async requestPasswordReset(@Body() dto: RequestPasswordResetDto): Promise<void> {
    await this.reset.request(dto);
  }

  @Post('password-reset/verify')
  @HttpCode(200)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  verifyPasswordReset(@Body() dto: VerifyPasswordResetDto) {
    return this.reset.verify(dto);
  }

  @Post('password-reset/complete')
  @HttpCode(204)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  async completePasswordReset(@Body() dto: CompletePasswordResetDto, @Ip() ip: string, @Headers('user-agent') ua?: string): Promise<void> {
    await this.reset.complete(dto, meta(ip, ua));
  }

  @Post('logout')
  @HttpCode(204)
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  async logout(@Auth() ctx: RequestContext): Promise<void> {
    await this.auth.logout(ctx);
  }

  @Post('confirm-password')
  @HttpCode(204)
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  async confirmPassword(@Auth() ctx: RequestContext, @Body() dto: ConfirmPasswordDto, @Ip() ip: string,
    @Headers('user-agent') ua?: string, @Headers('x-device-label') label?: string): Promise<void> {
    await this.auth.confirmPassword(ctx, dto.password, meta(ip, ua, label));
  }

  @Post('change-password')
  @HttpCode(204)
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  async changePassword(@Auth() ctx: RequestContext, @Body() dto: ChangePasswordDto, @Ip() ip: string,
    @Headers('user-agent') ua?: string, @Headers('x-device-label') label?: string): Promise<void> {
    await this.auth.changePassword(ctx, dto, meta(ip, ua, label));
  }
}
