import { Body, Controller, Get, Headers, HttpCode, Ip, Param, Post } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Auth } from '../auth/jwt-auth.guard';
import { RequirePermission } from '../auth/permission.guard';
import { UuidPipe } from '../common/uuid.pipe';
import type { RequestContext } from '../database/request-context';
import { ChangeSubscriptionDto, QuoteSubscriptionDto } from './dto/subscription.dto';
import { SubscriptionService } from './subscription.service';

/** Seules routes métier ouvertes à une entreprise bloquée. La permission reste toujours exigée. */
const CanView = () => RequirePermission('subscriptions.view', { allowInactiveSubscription: true });
const CanManage = () => RequirePermission('subscriptions.manage', { allowInactiveSubscription: true });

@ApiTags('subscription')
@Controller('subscription')
export class SubscriptionController {
  constructor(private readonly subscription: SubscriptionService) {}

  @Get() @CanView()
  overview(@Auth() ctx: RequestContext) {
    return this.subscription.overview(ctx);
  }

  @Get('plans') @CanView()
  plans(@Auth() ctx: RequestContext) {
    return this.subscription.plans(ctx);
  }

  @Get('invoices') @CanView()
  invoices(@Auth() ctx: RequestContext) {
    return this.subscription.invoices(ctx);
  }

  @Get('invoices/:id') @CanView()
  invoice(@Auth() ctx: RequestContext, @Param('id', UuidPipe) id: string) {
    return this.subscription.invoice(ctx, id);
  }

  @Post('quote') @HttpCode(200) @CanManage()
  quote(@Auth() ctx: RequestContext, @Body() dto: QuoteSubscriptionDto) {
    return this.subscription.quote(ctx, dto);
  }

  @Post('change') @HttpCode(200) @CanManage()
  change(@Auth() ctx: RequestContext, @Body() dto: ChangeSubscriptionDto, @Ip() ip: string, @Headers('user-agent') userAgent?: string) {
    return this.subscription.change(ctx, dto, { ip, userAgent });
  }

  @Post('renew') @HttpCode(200) @CanManage()
  renew(@Auth() ctx: RequestContext, @Ip() ip: string, @Headers('user-agent') userAgent?: string) {
    return this.subscription.change(ctx, null, { ip, userAgent });
  }

  @Post('cancel') @HttpCode(204) @CanManage()
  async cancel(@Auth() ctx: RequestContext, @Ip() ip: string, @Headers('user-agent') userAgent?: string): Promise<void> {
    await this.subscription.setCancellation(ctx, true, { ip, userAgent });
  }

  @Post('resume') @HttpCode(204) @CanManage()
  async resume(@Auth() ctx: RequestContext, @Ip() ip: string, @Headers('user-agent') userAgent?: string): Promise<void> {
    await this.subscription.setCancellation(ctx, false, { ip, userAgent });
  }
}
