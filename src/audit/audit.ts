import type { Trx } from '../database/db.service';
import type { RequestContext } from '../database/request-context';

export interface AuditEntry {
  action: string; // ex. 'access.denied', 'employee.create'
  outcome?: 'success' | 'denied' | 'failure';
  resourceType?: string;
  resourceId?: string;
  ip?: string;
  userAgent?: string;
  /** Jamais de montant, mot de passe, jeton ni secret (également rejetés par un CHECK SQL). */
  details?: Record<string, string | number | boolean | null>;
}

/** Ajoute une ligne au journal d'audit, dans la transaction de l'opération journalisée. */
export async function writeAudit(trx: Trx, ctx: RequestContext, entry: AuditEntry): Promise<void> {
  await trx.insertInto('audit.audit_log').values({
    company_id: ctx.companyId,
    actor_user_id: ctx.userId,
    actor_membership_id: ctx.membershipId,
    action: entry.action,
    outcome: entry.outcome ?? 'success',
    resource_type: entry.resourceType ?? null,
    resource_id: entry.resourceId ?? null,
    ip_address: entry.ip ?? null,
    user_agent: entry.userAgent?.slice(0, 300) ?? null,
    details: JSON.stringify(entry.details ?? {}),
  }).execute();
}
