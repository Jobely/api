import { Body, Controller, Get, Header, Headers, HttpCode, Ip, Param, Post, Query, StreamableFile, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiProduces, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Auth, JwtAuthGuard } from '../auth/jwt-auth.guard';
import { UuidPipe } from '../common/uuid.pipe';
import type { RequestContext } from '../database/request-context';
import { DocumentQuery } from '../payroll/dto/payout.dto';
import { DataExportService } from './data-export.service';
import { DataRequestsService } from './data-requests.service';
import { CreateDataRequestDto } from './dto/data-request.dto';

/** Ses propres données : aucune responsabilité n'est nécessaire. */
@ApiTags('me')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('me')
export class MyDataController {
  constructor(private readonly exporter: DataExportService, private readonly requests: DataRequestsService) {}

  /** PDF produit à la demande, jamais conservé. Mot de passe confirmé exigé. */
  @Get('export')
  @ApiProduces('application/pdf')
  @Header('Cache-Control', 'no-store')
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  async export(@Auth() ctx: RequestContext, @Query() { lang }: DocumentQuery, @Ip() ip: string, @Headers('user-agent') userAgent?: string) {
    const { name, content } = await this.exporter.export(ctx, lang, { ip, userAgent });
    return new StreamableFile(content, { type: 'application/pdf', disposition: `attachment; filename="${name}"` });
  }

  @Get('data-requests')
  mine(@Auth() ctx: RequestContext) {
    return this.requests.mine(ctx);
  }

  @Post('data-requests')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  create(@Auth() ctx: RequestContext, @Body() dto: CreateDataRequestDto, @Ip() ip: string, @Headers('user-agent') userAgent?: string) {
    return this.requests.create(ctx, dto, { ip, userAgent });
  }

  @Post('data-requests/:id/withdraw')
  @HttpCode(200)
  withdraw(@Auth() ctx: RequestContext, @Param('id', UuidPipe) id: string, @Ip() ip: string, @Headers('user-agent') userAgent?: string) {
    return this.requests.withdraw(ctx, id, { ip, userAgent });
  }
}
