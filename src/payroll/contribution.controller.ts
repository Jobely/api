import { Body, Controller, Get, Headers, HttpCode, Ip, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Auth } from '../auth/jwt-auth.guard';
import { RequirePermission } from '../auth/permission.guard';
import type { RequestContext } from '../database/request-context';
import { ContributionService } from './contribution.service';
import { ContributionDto, EndContributionDto } from './dto/contribution.dto';

@ApiTags('payroll')
@Controller('payroll/contributions')
export class ContributionController {
  constructor(private readonly contributions: ContributionService) {}

  @Get()
  @RequirePermission('payroll.estimate.view')
  list(@Auth() ctx: RequestContext) {
    return this.contributions.list(ctx);
  }

  /** Mot de passe confirmé exigé pour toute écriture. */
  @Post()
  @RequirePermission('payroll.validate')
  create(@Auth() ctx: RequestContext, @Body() dto: ContributionDto, @Ip() ip: string, @Headers('user-agent') userAgent?: string) {
    return this.contributions.create(ctx, dto, { ip, userAgent });
  }

  /** Nouvelles règles à partir d'un mois ; les anciennes restent dans l'historique. */
  @Post(':id/changes')
  @RequirePermission('payroll.validate')
  change(@Auth() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ContributionDto, @Ip() ip: string, @Headers('user-agent') userAgent?: string) {
    return this.contributions.change(ctx, id, dto, { ip, userAgent });
  }

  @Post(':id/end')
  @HttpCode(200)
  @RequirePermission('payroll.validate')
  end(@Auth() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string, @Body() { from }: EndContributionDto, @Ip() ip: string, @Headers('user-agent') userAgent?: string) {
    return this.contributions.end(ctx, id, from, { ip, userAgent });
  }
}
