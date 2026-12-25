import { Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import { writeAudit } from '../audit/audit';
import { apiError } from '../common/api-error';
import { DbService, Trx } from '../database/db.service';
import type { RequestContext } from '../database/request-context';
import { lockEmployeeInScope } from '../employees/employee-scope';
import { notify } from '../notifications/notify';
import { ASSIGNABLE_ROLES, AssignableRole } from './dto/roles.dto';

export interface RoleHolders {
  code: AssignableRole;
  holders: { id: string; firstName: string; lastName: string }[]; // fiches collaborateurs
}

interface Meta { ip?: string; userAgent?: string }

/** Responsables RH, paie et finance : rôles système ajoutés à celui de collaborateur. */
@Injectable()
export class RolesService {
  constructor(private readonly db: DbService) {}

  async list(ctx: RequestContext): Promise<{ items: RoleHolders[] }> {
    return this.db.withContext(ctx, async (trx) => ({ items: await this.load(trx) }));
  }

  /** Remplace les responsabilités d'une personne. L'effet est immédiat : chaque requête relit les droits. */
  async set(ctx: RequestContext, employeeId: string, roles: AssignableRole[], meta: Meta): Promise<{ items: RoleHolders[] }> {
    const items = await this.db.withContext(ctx, async (trx) => {
      const employee = await lockEmployeeInScope(trx, ctx, employeeId, 'roles.assign', meta);
      if (!employee) return null;
      if (employee.status === 'archived') throw apiError.employeeArchived();
      const target = employee.membership_id;
      if (!target) throw apiError.conflict('member_without_account', 'Cette personne n\'a pas encore de compte.');
      const { rows: [who] } = await sql<{ owner: boolean; targetOwner: boolean }>`
        select iam.is_owner(${ctx.membershipId}) as owner, iam.is_owner(${target}) as "targetOwner"`.execute(trx);
      if (who.targetOwner) throw apiError.conflict('owner_has_all_rights', 'Le propriétaire a déjà tous les droits.');
      if (target === ctx.membershipId) throw apiError.permissionDenied(); // personne ne change ses propres droits

      const { rows: held } = await sql<{ code: AssignableRole }>`
        select distinct r.code from iam.role_assignment ra join iam.role r on r.id = ra.role_id
        where ra.membership_id = ${target} and ra.revoked_at is null and r.is_system and r.code in (${sql.join([...ASSIGNABLE_ROLES])})`.execute(trx);
      const current = held.map((r) => r.code);
      const added = roles.filter((r) => !current.includes(r));
      const removed = current.filter((r) => !roles.includes(r));
      if (added.length + removed.length === 0) return this.load(trx);
      if (!who.owner) await this.assertHoldsEverything(trx, ctx, [...added, ...removed]);

      if (removed.length > 0) {
        await sql`update iam.role_assignment ra set revoked_at = now() from iam.role r
                  where r.id = ra.role_id and ra.membership_id = ${target} and ra.revoked_at is null
                    and r.is_system and r.code in (${sql.join(removed)})`.execute(trx);
      }
      if (added.length > 0) {
        await sql`insert into iam.role_assignment (company_id, membership_id, role_id, scope_type, granted_by_membership_id)
                  select ${ctx.companyId}, ${target}, r.id, 'company', ${ctx.membershipId}
                  from iam.role r where r.is_system and r.code in (${sql.join(added)})`.execute(trx);
      }
      await writeAudit(trx, ctx, {
        action: 'roles.changed', resourceType: 'employee', resourceId: employeeId, ...meta,
        details: { added: added.join(','), removed: removed.join(',') },
      });
      if (added.length > 0) await notify(trx, { to: { employee: employeeId }, kind: 'team.role_granted', data: { roles: added } });
      return this.load(trx);
    });
    if (!items) throw apiError.employeeNotFound();
    return { items };
  }

  /** On ne donne ni ne retire un droit que l'on n'a pas soi-même sur toute l'entreprise. */
  private async assertHoldsEverything(trx: Trx, ctx: RequestContext, roles: AssignableRole[]): Promise<void> {
    const { rows } = await sql`
      select 1 from iam.role r join iam.role_permission rp on rp.role_id = r.id
      where r.is_system and r.code in (${sql.join(roles)})
        and not exists (select 1 from iam.effective_permissions(${ctx.membershipId}) p
                        where p.permission_code = rp.permission_code and p.scope_type = 'company' and p.scope_rule = 'assignment')
      limit 1`.execute(trx);
    if (rows.length > 0) throw apiError.permissionDenied();
  }

  private async load(trx: Trx): Promise<RoleHolders[]> {
    const { rows } = await sql<{ code: AssignableRole; id: string; firstName: string; lastName: string }>`
      select distinct r.code, e.id, e.first_name as "firstName", e.last_name as "lastName"
      from iam.role_assignment ra join iam.role r on r.id = ra.role_id
      join platform.membership m on m.id = ra.membership_id and m.status = 'active'
      join hr.employee e on e.membership_id = m.id
      where ra.revoked_at is null and r.is_system and r.code in (${sql.join([...ASSIGNABLE_ROLES])})
      order by e.last_name, e.first_name, e.id`.execute(trx);
    return ASSIGNABLE_ROLES.map((code) => ({
      code, holders: rows.filter((r) => r.code === code).map(({ id, firstName, lastName }) => ({ id, firstName, lastName })),
    }));
  }
}
