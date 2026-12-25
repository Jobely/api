import { Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import { MfaService } from '../auth/mfa.service';
import { apiError } from '../common/api-error';
import { DbService } from '../database/db.service';
import { AdminContext, writeAdminAudit } from './admin-auth.service';
import type { ResetMfaDto } from './dto/admin.dto';

/** Assistance aux comptes clients, sans accès à leurs données. */
@Injectable()
export class AdminAccountsService {
  constructor(private readonly db: DbService, private readonly mfa: MfaService) {}

  /** Téléphone et codes de secours perdus, quand l'entreprise ne peut pas le faire. L'identité se vérifie AVANT, hors de l'application. */
  async resetMfa(admin: AdminContext, dto: ResetMfaDto): Promise<void> {
    const account = await this.db.withAdmin(async (trx) => {
      const { rows: [r] } = await sql<{ id: string; email: string }>`select o_user as id, o_email as email from platform.admin_reset_mfa(${dto.email})`.execute(trx);
      if (!r) throw apiError.resourceNotFound();
      await writeAdminAudit(trx, admin, 'admin.account.mfa_reset', { type: 'user_account', id: r.id }, { reason: dto.reason });
      return r;
    });
    await this.mfa.warnRemoved('support', account.email, null);
  }
}
