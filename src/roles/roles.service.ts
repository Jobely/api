import { Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import { writeAudit } from '../audit/audit';
import type { PermissionCode } from '../auth/permission.guard';
import { apiError } from '../common/api-error';
import { shownName } from '../common/lang';
import { mapPgError } from '../common/pg-error';
import { DbService, Trx } from '../database/db.service';
import type { RequestContext } from '../database/request-context';
import { lockCompany, lockEmployeeInScope } from '../employees/employee-scope';
import { announceGroupChange } from '../groups/group-notices';
import { notify } from '../notifications/notify';
import { COMPANY_ROLES, SaveRoleTypeDto, SetRolesDto, TEAM_LEADER, TICKABLE_RIGHTS, TickableRight } from './dto/roles.dto';

export interface RoleHolder {
  id: string; // fiche collaborateur
  firstName: string;
  lastName: string;
  groups: { id: string; name: string }[]; // vide : toute l'entreprise
}
export interface RoleType {
  id: string;
  code: string;
  name: string; // dans la langue du lecteur s'il est fourni par Jobely
  builtIn: boolean;
  /** Faux : personne n'exerce plus ses droits, mais les attributions restent. */
  active: boolean;
  /** Droits cochés par l'entreprise ; vide pour un type fourni par Jobely. */
  rights: TickableRight[];
  /** Sur quoi il se donne. */
  extent: 'company' | 'groups' | 'any';
  holders: RoleHolder[];
}
export interface RoleTypes { items: RoleType[] }

interface Meta { ip?: string; userAgent?: string }
interface Held { id: string; code: string; group: string | null }

/** Types fournis par Jobely que l'on confie ici ; ni propriétaire, ni administrateur, ni collaborateur. */
const BUILT_IN = [TEAM_LEADER, ...COMPANY_ROLES];
const handled = sql`(not r.is_system or r.code in (${sql.join(BUILT_IN)}))`;

/** Types de responsabilité et personnes à qui ils sont confiés. L'effet est immédiat : chaque requête relit les droits. */
@Injectable()
export class RolesService {
  constructor(private readonly db: DbService) {}

  async list(ctx: RequestContext): Promise<RoleTypes> {
    return this.db.withContext(ctx, (trx) => this.load(trx));
  }

  // ------------------------------------------------------------------ types
  create(ctx: RequestContext, dto: SaveRoleTypeDto, meta: Meta): Promise<RoleTypes> {
    return this.manage(ctx, meta, async (trx) => {
      const { rows: [type] } = await sql<{ id: string }>`
        insert into iam.role (company_id, name) values (${ctx.companyId}, ${dto.name}) returning id`.execute(trx);
      const rights = withImplied(dto.rights);
      await this.addRights(trx, type.id, rights);
      await this.assertHoldsRole(trx, ctx, [type.id]);
      await writeAudit(trx, ctx, { action: 'roles.type_created', resourceType: 'role', resourceId: type.id, ...meta, details: { rights: rights.join(',') } });
      return this.load(trx);
    });
  }

  /** Nom et droits d'un type de l'entreprise. Ceux qui le portent gagnent ou perdent les droits aussitôt. */
  update(ctx: RequestContext, id: string, dto: SaveRoleTypeDto, meta: Meta): Promise<RoleTypes> {
    return this.manage(ctx, meta, async (trx) => {
      const { rows: [type] } = await sql<{ name: string; rights: TickableRight[] }>`
        select r.name, ${rightsOf} as rights from iam.role r where r.id = ${id} and not r.is_system`.execute(trx);
      if (!type) return null;
      const wanted = withImplied(dto.rights);
      const added = wanted.filter((r) => !type.rights.includes(r));
      const removed = type.rights.filter((r) => !wanted.includes(r));
      if (added.length + removed.length === 0 && type.name === dto.name) return this.load(trx);
      if (added.length + removed.length > 0) {
        await this.assertHoldsRole(trx, ctx, [id]);
        if (removed.length > 0) {
          await sql`delete from iam.role_permission rp using iam.tickable_rights() t
                    where rp.role_id = ${id} and t.permission_code = rp.permission_code and t.right_code in (${sql.join(removed)})`.execute(trx);
        }
        await this.addRights(trx, id, added);
        await this.assertHoldsRole(trx, ctx, [id]);
      }
      if (type.name !== dto.name) await sql`update iam.role set name = ${dto.name} where id = ${id}`.execute(trx);
      await writeAudit(trx, ctx, {
        action: 'roles.type_changed', resourceType: 'role', resourceId: id, ...meta,
        details: { renamed: type.name !== dto.name, added: added.join(','), removed: removed.join(',') },
      });
      return this.load(trx);
    });
  }

  /** Les attributions restent : les droits reviennent à la réactivation. Le propriétaire garde toujours les siens. */
  setActive(ctx: RequestContext, id: string, active: boolean, meta: Meta): Promise<RoleTypes> {
    return this.manage(ctx, meta, async (trx) => {
      const { rows } = await sql`select 1 from iam.role r where r.id = ${id} and ${handled}`.execute(trx);
      if (rows.length === 0) return null;
      await this.assertHoldsRole(trx, ctx, [id]);
      const changed = active
        ? await sql`delete from iam.disabled_role where role_id = ${id} returning role_id`.execute(trx)
        : await sql`insert into iam.disabled_role (company_id, role_id) values (${ctx.companyId}, ${id}) on conflict do nothing returning role_id`.execute(trx);
      if (changed.rows.length > 0) {
        await writeAudit(trx, ctx, { action: active ? 'roles.type_enabled' : 'roles.type_disabled', resourceType: 'role', resourceId: id, ...meta });
      }
      return this.load(trx);
    });
  }

  // ------------------------------------------------------------------ personnes
  /** Remplace les responsabilités d'une personne : `roles` pour toute l'entreprise, `groupRoles` (si fourni) sur des groupes. */
  async set(ctx: RequestContext, employeeId: string, dto: SetRolesDto, meta: Meta): Promise<RoleTypes> {
    if (dto.groupRoles?.some((g) => dto.roles.includes(g.code))) throw apiError.invalidField('groupRoles', 'alreadyCompanyWide');
    const types = await this.db.withContext(ctx, async (trx) => {
      await lockCompany(trx, ctx);
      const employee = await lockEmployeeInScope(trx, ctx, employeeId, 'roles.assign', meta);
      if (!employee) return null;
      if (employee.status === 'archived') throw apiError.employeeArchived();
      const target = employee.membership_id;
      if (!target) throw apiError.conflict('member_without_account', 'Cette personne n\'a pas encore de compte.');
      const { rows: [who] } = await sql<{ targetOwner: boolean }>`select iam.is_owner(${target}) as "targetOwner"`.execute(trx);
      if (who.targetOwner) throw apiError.conflict('owner_has_all_rights', 'Le propriétaire a déjà tous les droits.');
      if (target === ctx.membershipId) throw apiError.permissionDenied(); // personne ne change ses propres droits

      const held = await this.held(trx, target);
      const wanted = await this.wanted(trx, dto);
      const same = (a: Held, b: Held) => a.code === b.code && a.group === b.group;
      const added = wanted.filter((w) => !held.some((h) => same(h, w)));
      // Donné pour toute l'entreprise, un type n'a plus besoin de ses groupes.
      const removed = held.filter((h) => !wanted.some((w) => same(h, w)) && (h.group === null || dto.groupRoles || dto.roles.includes(h.code)));
      if (added.length + removed.length === 0) return this.load(trx);

      // Nommer un autre chef d'équipe relève de l'organisation (src/groups), pas d'un droit que l'on aurait soi-même.
      await this.assertHoldsRole(trx, ctx, [...added, ...removed].filter((h) => h.code !== TEAM_LEADER).map((h) => h.id));
      await this.assertActive(trx, added.filter((a) => !held.some((h) => h.code === a.code)));
      await this.revoke(trx, target, removed);
      for (const a of added) {
        await sql`insert into iam.role_assignment (company_id, membership_id, role_id, scope_type, scope_id, granted_by_membership_id)
                  values (${ctx.companyId}, ${target}, ${a.id}, ${a.group ? 'team' : 'company'}, ${a.group}::uuid, ${ctx.membershipId})`.execute(trx);
      }
      const codes = (list: Held[]) => [...new Set(list.map((h) => h.code))];
      await writeAudit(trx, ctx, {
        action: 'roles.changed', resourceType: 'employee', resourceId: employeeId, ...meta,
        details: { added: codes(added).join(','), removed: codes(removed).join(',') },
      });
      const discovered = codes(added).filter((c) => c !== TEAM_LEADER && !held.some((h) => h.code === c));
      if (discovered.length > 0) await notify(trx, { to: { employee: employeeId }, kind: 'team.role_granted', data: { roles: discovered } });
      for (const a of added) if (a.code === TEAM_LEADER && a.group) await this.announceLeader(trx, employeeId, a.group);
      return this.load(trx);
    }).catch((e) => { throw mapPgError(e); });
    if (!types) throw apiError.employeeNotFound();
    return types;
  }

  // ------------------------------------------------------------------ interne
  private async held(trx: Trx, membershipId: string): Promise<Held[]> {
    const { rows } = await sql<Held>`
      select distinct r.id, r.code, case when ra.scope_type = 'team' then ra.scope_id end as "group"
      from iam.role_assignment ra join iam.role r on r.id = ra.role_id
      where ra.membership_id = ${membershipId} and ra.revoked_at is null and ${handled}`.execute(trx);
    return rows;
  }

  private async wanted(trx: Trx, dto: SetRolesDto): Promise<Held[]> {
    const { rows: types } = await sql<{ id: string; code: string }>`select r.id, r.code from iam.role r where ${handled}`.execute(trx);
    const idOf = (code: string, field: string) => {
      const type = types.find((t) => t.code === code);
      if (!type) throw apiError.invalidField(field, 'exists');
      return type.id;
    };
    const groups = [...new Set(dto.groupRoles?.flatMap((g) => g.groupIds) ?? [])];
    if (groups.length > 0) {
      const { rows } = await sql`select 1 from org.team where id in (${sql.join(groups)}) and archived_at is null`.execute(trx);
      if (rows.length !== groups.length) throw apiError.invalidField('groupRoles', 'exists');
    }
    return [
      ...dto.roles.map((code) => ({ id: idOf(code, 'roles'), code, group: null })),
      ...(dto.groupRoles ?? []).flatMap((g) => g.groupIds.map((group) => ({ id: idOf(g.code, 'groupRoles'), code: g.code, group }))),
    ];
  }

  private async revoke(trx: Trx, membershipId: string, removed: Held[]): Promise<void> {
    for (const h of removed) {
      await sql`update iam.role_assignment set revoked_at = now()
                where membership_id = ${membershipId} and role_id = ${h.id} and revoked_at is null
                  and ${h.group ? sql`scope_type = 'team' and scope_id = ${h.group}` : sql`scope_type <> 'team'`}`.execute(trx);
    }
  }

  /** Confier un type désactivé ne donnerait aucun droit : à réactiver d'abord. */
  private async assertActive(trx: Trx, types: Held[]): Promise<void> {
    if (types.length === 0) return;
    const { rows } = await sql`select 1 from iam.disabled_role where role_id in (${sql.join(types.map((t) => t.id))}) limit 1`.execute(trx);
    if (rows.length > 0) throw apiError.conflict('responsibility_disabled', 'Cette responsabilité est désactivée.');
  }

  /** Hors propriétaire, on ne donne, ne change ni ne retire un droit que l'on n'a pas soi-même sur toute l'entreprise. */
  private async assertHoldsRole(trx: Trx, ctx: RequestContext, roleIds: string[]): Promise<void> {
    if (roleIds.length === 0) return;
    const { rows } = await sql`
      select 1 from iam.role_permission rp
      where rp.role_id in (${sql.join(roleIds)}) and not iam.is_owner(${ctx.membershipId})
        and not iam.can_company(${ctx.membershipId}, rp.permission_code) limit 1`.execute(trx);
    if (rows.length > 0) throw apiError.permissionDenied();
  }

  private async addRights(trx: Trx, roleId: string, rights: TickableRight[]): Promise<void> {
    if (rights.length === 0) return;
    await sql`insert into iam.role_permission (role_id, permission_code)
              select ${roleId}, t.permission_code from iam.tickable_rights() t where t.right_code in (${sql.join(rights)})`.execute(trx);
  }

  private async announceLeader(trx: Trx, leader: string, groupId: string): Promise<void> {
    const { rows } = await sql<{ id: string }>`
      select employee_id as id from org.team_member where team_id = ${groupId} and valid_during @> current_date`.execute(trx);
    await announceGroupChange(trx, { groupId, leaders: [leader], members: rows.map((r) => r.id), newLeaders: [leader], newMembers: [] });
  }

  private async load(trx: Trx): Promise<RoleTypes> {
    const { rows: types } = await sql<Omit<RoleType, 'holders'>>`
      select r.id, r.code, ${shownName('role', 'r')} as name, r.is_system as "builtIn",
             not exists (select 1 from iam.disabled_role d where d.role_id = r.id) as active,
             case when r.is_system then '{}'::text[] else ${rightsOf} end as rights,
             case when r.is_system then case when r.code = ${TEAM_LEADER} then 'groups' else 'company' end
                  when exists (select 1 from iam.role_permission rp join iam.tickable_rights() t on t.permission_code = rp.permission_code
                               where rp.role_id = r.id and t.company_wide) then 'company' else 'any' end as extent
      from iam.role r where ${handled}
      order by r.is_system desc, array_position(${BUILT_IN}::text[], r.code), r.created_at, r.id`.execute(trx);
    const { rows: holders } = await sql<RoleHolder & { roleId: string }>`
      select ra.role_id as "roleId", e.id, e.first_name as "firstName", e.last_name as "lastName",
             case when bool_or(ra.scope_type <> 'team') then '[]'::json
                  else json_agg(json_build_object('id', t.id, 'name', t.name) order by lower(t.name), t.id) end as groups
      from iam.role_assignment ra join iam.role r on r.id = ra.role_id
      join platform.membership m on m.id = ra.membership_id and m.status = 'active'
      join hr.employee e on e.membership_id = m.id
      left join org.team t on ra.scope_type = 'team' and t.id = ra.scope_id
      where ra.revoked_at is null and ${handled}
      group by ra.role_id, e.id order by e.last_name, e.first_name, e.id`.execute(trx);
    return { items: types.map((t) => ({ ...t, holders: holders.filter((h) => h.roleId === t.id).map(({ roleId: _, ...h }) => h) })) };
  }

  /** Ces réglages valent pour toute l'entreprise. `null` : introuvable. */
  private async manage(ctx: RequestContext, meta: Meta, action: (trx: Trx) => Promise<RoleTypes | null>): Promise<RoleTypes> {
    const permission: PermissionCode = 'roles.manage';
    const result = await this.db.withContext(ctx, async (trx) => {
      const { rows } = await sql<{ allowed: boolean }>`select iam.can_company(${ctx.membershipId}, ${permission}) as allowed`.execute(trx);
      if (rows[0].allowed) {
        await lockCompany(trx, ctx);
        return action(trx);
      }
      await writeAudit(trx, ctx, { action: 'access.denied', outcome: 'denied', ...meta, details: { permission, reason: 'out_of_scope' } });
      return 'denied' as const;
    }).catch((e) => { throw mapPgError(e); });
    if (result === 'denied') throw apiError.permissionDenied();
    if (result === null) throw apiError.resourceNotFound();
    return result;
  }
}

/** Droits cochés d'un type `r`, dans l'ordre où ils sont proposés. */
const rightsOf = sql<TickableRight[]>`array(
  select t.right_code from iam.role_permission rp join iam.tickable_rights() t on t.permission_code = rp.permission_code
  where rp.role_id = r.id group by t.right_code order by array_position(${[...TICKABLE_RIGHTS]}::text[], t.right_code))`;

/** Inviter quelqu'un, c'est aussi voir sa fiche. */
const withImplied = (rights: TickableRight[]): TickableRight[] =>
  TICKABLE_RIGHTS.filter((r) => rights.includes(r) || (r === 'employees' && rights.includes('invite')));
