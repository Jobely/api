import { Body, Controller, Delete, Get, Headers, HttpCode, Ip, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Auth, JwtAuthGuard } from '../auth/jwt-auth.guard';
import type { RequestContext } from '../database/request-context';
import { AccountDeletionService } from './account-deletion.service';
import { DeleteAccountDto } from './dto/delete-account.dto';

@ApiTags('me')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('me/deletion')
export class OwnDeletionController {
  constructor(private readonly deletion: AccountDeletionService) {}

  @Get()
  preview(@Auth() ctx: RequestContext) { return this.deletion.preview(ctx); }

  /** Exige le mot de passe confirmé depuis moins de 10 minutes. */
  @Post()
  @HttpCode(200)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  request(@Auth() ctx: RequestContext, @Ip() ip: string, @Headers('user-agent') userAgent?: string) { return this.deletion.request(ctx, { ip, userAgent }); }

  @Delete()
  @HttpCode(204)
  async cancel(@Auth() ctx: RequestContext, @Ip() ip: string, @Headers('user-agent') userAgent?: string): Promise<void> { await this.deletion.cancel(ctx, { ip, userAgent }); }
}

@ApiTags('auth')
@Controller('auth/delete-account')
export class PublicDeletionController {
  constructor(private readonly deletion: AccountDeletionService) {}

  /** Mêmes contrôles que la connexion : essais comptés, compte verrouillé, code du compte protégé. */
  @Post()
  @HttpCode(200)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  request(@Body() dto: DeleteAccountDto, @Ip() ip: string, @Headers('user-agent') userAgent?: string, @Headers('x-device-label') deviceLabel?: string) {
    return this.deletion.withCredentials(dto, { ip, userAgent, deviceLabel });
  }
}
