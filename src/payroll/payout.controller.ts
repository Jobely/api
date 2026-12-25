import { Body, Controller, Get, Header, Headers, HttpCode, Ip, Param, Post, Query, StreamableFile } from '@nestjs/common';
import { ApiProduces, ApiTags } from '@nestjs/swagger';
import { Auth } from '../auth/jwt-auth.guard';
import { RequirePermission } from '../auth/permission.guard';
import type { RequestContext } from '../database/request-context';
import { MonthParam } from '../time-periods/dto/time-period.dto';
import { PaySheetParam } from './dto/pay-month.dto';
import { AddPayoutsDto, CancelPayoutDto, DocumentQuery, ExportQuery, PayoutParam } from './dto/payout.dto';
import { PayDocumentService, PayFile } from './pay-document.service';
import { PayoutService } from './payout.service';

@ApiTags('payroll')
@Controller('payroll')
export class PayoutController {
  constructor(private readonly payouts: PayoutService, private readonly documents: PayDocumentService) {}

  /** Note ce que l'entreprise a payé elle-même, en tout ou en partie. */
  @Post('months/:month/payouts')
  @HttpCode(200)
  @RequirePermission('payments.track.update')
  add(@Auth() ctx: RequestContext, @Param() { month }: MonthParam, @Body() dto: AddPayoutsDto, @Ip() ip: string, @Headers('user-agent') userAgent?: string) {
    return this.payouts.add(ctx, month, dto, { ip, userAgent });
  }

  @Post('months/:month/employees/:employeeId/payouts/:id/cancel')
  @HttpCode(200)
  @RequirePermission('payments.track.update')
  cancel(@Auth() ctx: RequestContext, @Param() { month, employeeId, id }: PayoutParam, @Body() { reason }: CancelPayoutDto, @Ip() ip: string, @Headers('user-agent') userAgent?: string) {
    return this.payouts.cancel(ctx, month, employeeId, id, reason, { ip, userAgent });
  }

  /** Récapitulatif PDF d'une paie validée. */
  @Get('months/:month/employees/:employeeId/recap')
  @ApiProduces('application/pdf')
  @Header('Cache-Control', 'no-store')
  @RequirePermission('payroll.export')
  async recap(@Auth() ctx: RequestContext, @Param() { month, employeeId }: PaySheetParam, @Query() { lang }: DocumentQuery, @Ip() ip: string, @Headers('user-agent') userAgent?: string) {
    return download(await this.documents.recap(ctx, month, employeeId, lang, { ip, userAgent }));
  }

  /** Son propre récapitulatif. */
  @Get('mine/:month/recap')
  @ApiProduces('application/pdf')
  @Header('Cache-Control', 'no-store')
  @RequirePermission('payroll.own.view')
  async ownRecap(@Auth() ctx: RequestContext, @Param() { month }: MonthParam, @Query() { lang }: DocumentQuery, @Ip() ip: string, @Headers('user-agent') userAgent?: string) {
    return download(await this.documents.ownRecap(ctx, month, lang, { ip, userAgent }));
  }

  /** CSV des paies validées du mois. Mot de passe confirmé exigé. */
  @Get('months/:month/export')
  @ApiProduces('text/csv')
  @Header('Cache-Control', 'no-store')
  @RequirePermission('payroll.export')
  async export(@Auth() ctx: RequestContext, @Param() { month }: MonthParam, @Query() query: ExportQuery, @Ip() ip: string, @Headers('user-agent') userAgent?: string) {
    return download(await this.documents.export(ctx, month, query, { ip, userAgent }));
  }
}

const download = ({ name, type, content }: PayFile) => new StreamableFile(content, { type, disposition: `attachment; filename="${name}"`, length: content.length });
