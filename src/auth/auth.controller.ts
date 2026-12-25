import { Body, Controller, Headers, HttpCode, Ip, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { RequestContext } from '../database/request-context';
import { AuthService, ClientMeta } from './auth.service';
import { ChangePasswordDto, ConfirmPasswordDto, LoginDto, RefreshDto, RegisterCompanyDto } from './dto/auth.dto';
import { Auth, JwtAuthGuard } from './jwt-auth.guard';

const meta = (ip: string, ua?: string, label?: string): ClientMeta => ({ ip, userAgent: ua, deviceLabel: label });

@ApiTags('auth')
@Controller('auth')
export class AuthController {
  constructor(private readonly auth: AuthService) {}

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
  async confirmPassword(@Auth() ctx: RequestContext, @Body() dto: ConfirmPasswordDto): Promise<void> {
    await this.auth.confirmPassword(ctx, dto.password);
  }

  @Post('change-password')
  @HttpCode(204)
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  async changePassword(@Auth() ctx: RequestContext, @Body() dto: ChangePasswordDto, @Ip() ip: string,
    @Headers('user-agent') ua?: string): Promise<void> {
    await this.auth.changePassword(ctx, dto, meta(ip, ua));
  }
}
