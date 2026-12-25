import { Body, Controller, Delete, Header, Headers, HttpCode, Ip, Param, Post } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Auth } from '../auth/jwt-auth.guard';
import { RequirePermission } from '../auth/permission.guard';
import { UuidPipe } from '../common/uuid.pipe';
import type { RequestContext } from '../database/request-context';
import { AcceptInvitationDto, ConfirmInvitationDto, InviteEmployeeDto, PreviewInvitationDto } from './dto/invitation.dto';
import { InvitationsService } from './invitations.service';

@ApiTags('invitations')
@Controller()
export class InvitationsController {
  constructor(private readonly invitations: InvitationsService) {}

  @Post('employees/:id/invitation')
  @RequirePermission('employees.create')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  invite(@Auth() ctx: RequestContext, @Param('id', UuidPipe) id: string, @Body() dto: InviteEmployeeDto,
    @Ip() ip: string, @Headers('user-agent') userAgent?: string) {
    return this.invitations.invite(ctx, id, dto, { ip, userAgent });
  }

  @Delete('employees/:id/invitation')
  @HttpCode(204)
  @RequirePermission('employees.create')
  async revoke(@Auth() ctx: RequestContext, @Param('id', UuidPipe) id: string,
    @Ip() ip: string, @Headers('user-agent') userAgent?: string): Promise<void> {
    await this.invitations.revoke(ctx, id, { ip, userAgent });
  }

  // Routes publiques : l'invité n'a pas encore de session. Le jeton passe dans le corps, jamais dans l'URL.
  @Post('invitations/preview')
  @HttpCode(200)
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  preview(@Body() dto: PreviewInvitationDto) {
    return this.invitations.preview(dto.token);
  }

  @Post('invitations/accept')
  @HttpCode(200)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  accept(@Body() dto: AcceptInvitationDto, @Ip() ip: string,
    @Headers('user-agent') userAgent?: string, @Headers('x-device-label') deviceLabel?: string) {
    return this.invitations.accept(dto, { ip, userAgent, deviceLabel });
  }

  @Post('invitations/confirm')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  confirm(@Body() dto: ConfirmInvitationDto, @Ip() ip: string, @Headers('user-agent') userAgent?: string) {
    return this.invitations.confirm(dto, { ip, userAgent });
  }
}
