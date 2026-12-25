import { Controller, Get, Headers, Ip, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Auth } from '../auth/jwt-auth.guard';
import { RequirePermission } from '../auth/permission.guard';
import type { RequestContext } from '../database/request-context';
import { AuditJournalService } from './audit-journal.service';
import { ListAuditDto } from './dto/audit.dto';

@ApiTags('audit')
@Controller('audit')
export class AuditController {
  constructor(private readonly journal: AuditJournalService) {}

  @Get()
  @RequirePermission('audit.view')
  list(@Auth() ctx: RequestContext, @Query() q: ListAuditDto, @Ip() ip: string, @Headers('user-agent') userAgent?: string) {
    return this.journal.list(ctx, q, { ip, userAgent });
  }
}
