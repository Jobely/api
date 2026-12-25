import { Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import { DbService } from '../database/db.service';
import type { RequestContext } from '../database/request-context';

@Injectable()
export class MeService {
  constructor(private readonly db: DbService) {}

  /** Profil de session : alimente AppSession côté Flutter (permissions = masquage d'UI uniquement). */
  async getProfile(ctx: RequestContext) {
    return this.db.withContext(ctx, async (trx) => {
      const user = await trx.selectFrom('platform.user_account').select(['id', 'email', 'locale', 'email_verified_at', 'temporary_password_expires_at']).where('id', '=', ctx.userId).executeTakeFirstOrThrow();
      const company = await trx.selectFrom('platform.company')
        .select(['id', 'legal_name', 'display_name', 'country_code', 'default_currency', 'default_timezone'])
        .where('id', '=', ctx.companyId).executeTakeFirstOrThrow();
      const employee = await trx.selectFrom('hr.employee').select(['id', 'first_name', 'last_name', 'job_title'])
        .where('membership_id', '=', ctx.membershipId).executeTakeFirst();
      const perms = await sql<{ permission_code: string; scope_type: string; scope_id: string | null; scope_rule: string }>`
        select permission_code, scope_type, scope_id, scope_rule from iam.effective_permissions(${ctx.membershipId})`.execute(trx);

      const access = await sql<{ active: boolean }>`select billing.has_active_access(${ctx.companyId}) as active`.execute(trx);

      return {
        user: { id: user.id, email: user.email, locale: user.locale, emailVerified: user.email_verified_at !== null },
        company: {
          id: company.id, legalName: company.legal_name, displayName: company.display_name,
          countryCode: company.country_code, currency: company.default_currency, timezone: company.default_timezone,
        },
        passwordChangeRequired: user.temporary_password_expires_at !== null, // true : l'app n'affiche que ce changement
        subscriptionActive: access.rows[0].active, // false : l'app n'affiche que l'écran d'abonnement
        membershipId: ctx.membershipId,
        employee: employee
          ? { id: employee.id, firstName: employee.first_name, lastName: employee.last_name, jobTitle: employee.job_title }
          : null,
        permissions: [...new Set(perms.rows.map((p) => p.permission_code))].sort(),
        permissionGrants: perms.rows.map((p) => ({ code: p.permission_code, scopeType: p.scope_type, scopeId: p.scope_id, scopeRule: p.scope_rule })),
      };
    }, { allowInactiveSubscription: true, allowTemporaryPassword: true });
  }
}
