import { Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import { writeAudit } from '../audit/audit';
import type { ClientMeta } from '../auth/auth.service';
import { MfaService } from '../auth/mfa.service';
import { assertRecentPassword } from '../auth/recent-password';
import { apiError } from '../common/api-error';
import { DbService, Trx } from '../database/db.service';
import type { RequestContext } from '../database/request-context';
import type { MfaPolicy } from './dto/security.dto';

export interface SecurityOverview {
  mfaRequired: MfaPolicy;
  members: { id: string; firstName: string; lastName: string; enabled: boolean; deadline: Date | null; owner: boolean }[];
}

/** Double authentification dans l'entreprise. Propriétaire seulement : ni les RH, ni la finance. */
@Injectable()
export class CompanySecurityService {
  constructor(private readonly db: DbService, private readonly mfa: MfaService) {}

  get(ctx: RequestContext, meta: ClientMeta): Promise<SecurityOverview> {
    return this.asOwner(ctx, meta, (trx) => this.load(trx));
  }

  setPolicy(ctx: RequestContext, mfaRequired: MfaPolicy, meta: ClientMeta): Promise<SecurityOverview> {
    return this.asOwner(ctx, meta, async (trx) => {
      await assertRecentPassword(trx, ctx);
      const before = (await this.load(trx)).mfaRequired;
      const { rows: [r] } = await sql<{ result: 'ok' | 'enable_first' }>`select platform.set_mfa_policy(${mfaRequired}) as result`.execute(trx);
      if (r.result === 'enable_first') throw apiError.conflict('mfa_enable_first', 'Activez d\'abord la double authentification sur votre propre compte.');
      if (before !== mfaRequired) {
        await writeAudit(trx, ctx, {
          action: 'security.mfa_policy_changed', resourceType: 'company', resourceId: ctx.companyId, ip: meta.ip, userAgent: meta.userAgent, details: { before, after: mfaRequired },
        });
      }
      return this.load(trx);
    });
  }

  /** Téléphone et codes de secours perdus. La personne garde son mot de passe, et est prévenue par e-mail. */
  async resetEmployee(ctx: RequestContext, employeeId: string, meta: ClientMeta): Promise<void> {
    const person = await this.asOwner(ctx, meta, async (trx) => {
      await assertRecentPassword(trx, ctx);
      const { rows: [r] } = await sql<{ result: 'ok' | 'not_found' | 'support' | 'not_enabled'; email: string; firstName: string }>`
        select o_result as result, o_email as email, o_first_name as "firstName" from platform.reset_employee_mfa(${employeeId})`.execute(trx);
      if (r.result === 'not_found') throw apiError.employeeNotFound();
      if (r.result === 'support') throw apiError.conflict('mfa_reset_by_support', 'Pour cette personne, la demande doit être faite à l\'équipe Jobely.');
      if (r.result === 'not_enabled') throw apiError.conflict('mfa_not_enabled', 'La double authentification n\'est pas active.');
      await writeAudit(trx, ctx, { action: 'account.mfa_reset', resourceType: 'employee', resourceId: employeeId, ip: meta.ip, userAgent: meta.userAgent, details: { by: 'owner' } });
      return r;
    });
    await this.mfa.warnRemoved('company', person.email, person.firstName);
  }

  private async asOwner<T>(ctx: RequestContext, meta: ClientMeta, action: (trx: Trx) => Promise<T>): Promise<T> {
    const result = await this.db.withContext(ctx, async (trx) => {
      const { rows: [r] } = await sql<{ owner: boolean }>`select iam.is_owner(${ctx.membershipId}) as owner`.execute(trx);
      if (r.owner) return { value: await action(trx) };
      await writeAudit(trx, ctx, { action: 'access.denied', outcome: 'denied', ip: meta.ip, userAgent: meta.userAgent, details: { reason: 'owner_only' } });
      return null;
    });
    if (!result) throw apiError.permissionDenied();
    return result.value;
  }

  private async load(trx: Trx): Promise<SecurityOverview> {
    const { rows: [policy] } = await sql<{ required: MfaPolicy }>`select mfa_required as required from platform.security_policy`.execute(trx);
    const { rows: members } = await sql<SecurityOverview['members'][number]>`
      select o_employee as id, o_first_name as "firstName", o_last_name as "lastName", o_enabled as enabled, o_deadline as deadline, o_owner as owner
      from platform.mfa_members()`.execute(trx);
    return { mfaRequired: policy?.required ?? 'off', members };
  }
}
