import { Body, Controller, Get, Headers, HttpCode, Ip, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Auth, JwtAuthGuard } from '../auth/jwt-auth.guard';
import type { RequestContext } from '../database/request-context';
import { AccountEmailService } from './account-email.service';
import { ConfirmEmailDto, RequestEmailCodeDto } from './dto/email.dto';
import { MeService } from './me.service';

@ApiTags('me')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('me')
export class MeController {
  constructor(private readonly me: MeService, private readonly accountEmail: AccountEmailService) {}

  @Get()
  profile(@Auth() ctx: RequestContext) {
    return this.me.getProfile(ctx);
  }

  /** Une autre adresse que l'actuelle exige le mot de passe confirmé depuis moins de 10 minutes. */
  @Post('email/code')
  @HttpCode(200)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  sendEmailCode(@Auth() ctx: RequestContext, @Body() dto: RequestEmailCodeDto) {
    return this.accountEmail.sendCode(ctx, dto.email);
  }

  @Post('email/verify')
  @HttpCode(204)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  async verifyEmail(@Auth() ctx: RequestContext, @Body() dto: ConfirmEmailDto, @Ip() ip: string, @Headers('user-agent') ua?: string): Promise<void> {
    await this.accountEmail.confirm(ctx, dto.code, { ip, userAgent: ua });
  }
}
