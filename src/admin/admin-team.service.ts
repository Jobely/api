import { Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import { apiError } from '../common/api-error';
import { DbService } from '../database/db.service';
import { AdminContext, writeAdminAudit } from './admin-auth.service';
import type { AdminRole } from './admin-rights';
import type { AdminAuditCategory, ListAdminAuditDto, UpdateMemberDto } from './dto/admin.dto';

/** Deuxième mot du code d'une action (« admin.plan.updated ») → rubrique. Un mot inconnu n'est rangé nulle part, mais reste visible. */
const CATEGORIES: Record<string, AdminAuditCategory> = {
  login: 'access', access: 'access',
  created: 'team', reset: 'team', disabled: 'team', enabled: 'team', role_changed: 'team',
  plan: 'catalog', region: 'catalog', settings: 'catalog',
  payment: 'payments', account: 'support',
};
/** Seuls détails renvoyés : aucune valeur ajoutée demain au journal ne sort sans avoir été choisie ici. */
const DETAILS = ['code', 'key', 'value', 'interval', 'fields', 'countries', 'currency', 'reason', 'role', 'right'];

interface AuditRow {
  id: string; at: Date; action: string; outcome: string; actor: string | null; ip: string | null; about: string | null; details: Record<string, unknown>;
}

/** Équipe Jobely : rôles, accès et journal de ses actions. Un compte ne se crée que par scripts/create-admin.js. */
@Injectable()
export class AdminTeamService {
  constructor(private readonly db: DbService) {}

  members() {
    return this.db.withAdmin(async (trx) => ({
      items: (await sql`select id, email::text as email, role, status, last_login_at as "lastLoginAt", created_at as "createdAt"
                        from platform.admin_account order by status, created_at, id`.execute(trx)).rows,
    }));
  }

  /** Effet immédiat : AdminGuard relit le rôle à chaque requête, et une désactivation ferme les sessions. */
  async update(admin: AdminContext, id: string, dto: UpdateMemberDto): Promise<void> {
    if (dto.role === undefined && dto.status === undefined) throw apiError.invalidField('body', 'isNotEmpty');
    await this.db.withAdmin(async (trx) => {
      const { rows: [before] } = await sql<{ role: AdminRole; status: string }>`select role, status from platform.admin_account where id = ${id}`.execute(trx);
      const { rows: [r] } = await sql<{ result: string }>`
        select platform.admin_update_member(${admin.adminId}, ${id}, ${dto.role ?? null}, ${dto.status ?? null}) as result`.execute(trx);
      if (r.result === 'not_found') throw apiError.resourceNotFound();
      if (r.result === 'own_account') throw apiError.conflict('own_admin_account', 'Votre propre accès doit être changé par quelqu\'un d\'autre.');
      if (r.result !== 'done') throw apiError.permissionDenied();
      const target = { type: 'admin_account', id };
      if (dto.role && dto.role !== before.role) await writeAdminAudit(trx, admin, 'admin.role_changed', target, { role: dto.role });
      if (dto.status && dto.status !== before.status) await writeAdminAudit(trx, admin, dto.status === 'active' ? 'admin.enabled' : 'admin.disabled', target);
    });
  }

  /** Journal des actions de l'équipe, les plus récentes d'abord. Rien de ce que fait une entreprise n'y figure. */
  journal(q: ListAdminAuditDto) {
    return this.db.withAdmin(async (trx) => {
      const words = Object.keys(CATEGORIES).filter((w) => CATEGORIES[w] === q.category);
      const { rows } = await sql<AuditRow>`
        select l.id, l.occurred_at as at, l.action, l.outcome, a.email::text as actor, host(l.ip_address) as ip, l.details,
               coalesce(t.email::text, p.name, r.name, pp.name) as about
        from audit.audit_log l
        left join platform.admin_account a on a.id = l.actor_user_id
        left join platform.admin_account t on l.resource_type = 'admin_account' and t.id = l.resource_id
        left join billing.plan p on l.resource_type = 'plan' and p.id = l.resource_id
        left join billing.price_region r on l.resource_type = 'price_region' and r.id = l.resource_id
        left join billing.plan pp on l.resource_type = 'plan_price' and pp.id::text = l.details->>'planId'
        where l.company_id is null and l.action like 'admin.%'
          and ${q.category ? sql`split_part(l.action, '.', 2) in (${sql.join(words)})` : sql`true`}
          and ${q.adminId ? sql`l.actor_user_id = ${q.adminId}` : sql`true`}
          and ${q.cursor ? sql`l.id < ${q.cursor}::bigint` : sql`true`}
        order by l.id desc limit ${q.limit + 1}`.execute(trx);
      const items = rows.slice(0, q.limit).map((e) => ({
        ...e, category: CATEGORIES[e.action.split('.')[1]] ?? null, details: Object.fromEntries(DETAILS.filter((k) => e.details[k] !== undefined).map((k) => [k, e.details[k]])),
      }));
      return { items, nextCursor: rows.length > q.limit ? items[items.length - 1].id : null };
    });
  }
}
