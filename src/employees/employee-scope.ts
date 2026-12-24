import { sql } from 'kysely';
import { writeAudit } from '../audit/audit';
import type { PermissionCode } from '../auth/permission.guard';
import type { Trx } from '../database/db.service';
import type { RequestContext } from '../database/request-context';

export interface LockedEmployee {
  membership_id: string | null;
  status: string;
  work_email: string | null;
  first_name: string;
}

/**
 * Verrouille une fiche si elle est dans le périmètre de l'appelant pour cette permission.
 * Sinon null, et la tentative est auditée si la fiche existe : l'appelant doit alors VALIDER la
 * transaction (renvoyer null) puis répondre 404 en dehors, pour ne pas perdre la trace.
 */
export async function lockEmployeeInScope(
  trx: Trx, ctx: RequestContext, id: string, permission: PermissionCode, meta: { ip?: string; userAgent?: string },
): Promise<LockedEmployee | null> {
  const { rows } = await sql<LockedEmployee & { allowed: boolean }>`
    select e.membership_id, e.status, e.work_email, e.first_name, iam.can(${ctx.membershipId}, ${permission}, e.id) as allowed
    from hr.employee e where e.id = ${id} for update of e`.execute(trx);
  if (rows[0]?.allowed) return rows[0];
  if (rows[0]) {
    await writeAudit(trx, ctx, {
      action: 'access.denied', outcome: 'denied', resourceType: 'employee', resourceId: id, ip: meta.ip, userAgent: meta.userAgent,
      details: { permission, reason: 'out_of_scope' },
    });
  }
  return null;
}
