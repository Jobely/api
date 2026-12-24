import { Controller, Get, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Auth, JwtAuthGuard } from '../auth/jwt-auth.guard';
import type { RequestContext } from '../database/request-context';
import { MeService } from './me.service';

@ApiTags('me')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('me')
export class MeController {
  constructor(private readonly me: MeService) {}

  @Get()
  profile(@Auth() ctx: RequestContext) {
    return this.me.getProfile(ctx);
  }
}
