import { Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import { writeAudit } from '../audit/audit';
import { apiError } from '../common/api-error';
import { mapPgError } from '../common/pg-error';
import { DbService, Trx } from '../database/db.service';
import type { RequestContext } from '../database/request-context';
import { lockCompany } from '../employees/employee-scope';
import type { SaveGroupDto } from './dto/group.dto';
import { announceGroupChange } from './group-notices';

interface Person { id: string; firstName: string; lastName: string; jobTitle: string | null }
export interface Group { id: string; name: string; members: Person[]; leaders: Person[] }
/** `leadersActive` faux : l'entreprise a désactivé la responsabilité « chef d'équipe » ; ils n'ont plus aucun droit. */
export interface Groups { leadersActive: boolean; items: Group[] }

interface Meta { ip?: string; userAgent?: string }
interface Current { members: string[]; leaders: string[] }

/**
 * Groupes de l'entreprise et leurs chefs d'équipe. Un chef d'équipe est une attribution du rôle « team_leader » sur le groupe :
 * il voit et valide les personnes de ses groupes, jamais les autres. Rien n'est supprimé : appartenances et attributions se ferment.
 */
@Injectable()
export class GroupsService {
  constructor(private readonly db: DbService) {}

  list(ctx: RequestContext, meta: Meta): Promise<Groups> {
    return this.run(ctx, ['organization.manage', 'roles.assign'], meta, (trx) => this.load(trx));
  }

  create(ctx: RequestContext, dto: SaveGroupDto, meta: Meta): Promise<Groups> {
    return this.run(ctx, ['organization.manage'], meta, async (trx) => {
      await lockCompany(trx, ctx);
      const { rows: [group] } = await sql<{ id: string }>`
        insert into org.team (company_id, name) values (${ctx.companyId}, ${dto.name}) returning id`.execute(trx);
      await writeAudit(trx, ctx, {
        action: 'group.created', resourceType: 'team', resourceId: group.id, ...meta, details: { members: dto.memberIds.length, leaders: dto.leaderIds.length },
      });
      await this.apply(trx, ctx, group.id, { members: [], leaders: [] }, dto, meta);
      return this.load(trx);
    });
  }

  update(ctx: RequestContext, id: string, dto: SaveGroupDto, meta: Meta): Promise<Groups> {
    return this.run(ctx, ['organization.manage'], meta, async (trx) => {
      await lockCompany(trx, ctx);
      const { rows: [group] } = await sql<{ name: string }>`select name from org.team where id = ${id} and archived_at is null`.execute(trx);
      if (!group) return null;
      if (group.name !== dto.name) await sql`update org.team set name = ${dto.name} where id = ${id}`.execute(trx);
      const changes = await this.apply(trx, ctx, id, await this.current(trx, id), dto, meta);
      if (changes || group.name !== dto.name) {
        await writeAudit(trx, ctx, {
          action: 'group.changed', resourceType: 'team', resourceId: id, ...meta,
          details: { renamed: group.name !== dto.name, membersAdded: changes?.membersAdded ?? 0, membersRemoved: changes?.membersRemoved ?? 0 },
        });
      }
      return this.load(trx);
    });
  }

  /** Ferme le groupe : plus personne n'y est, et toute responsabilité donnée sur lui s'arrête. */
  archive(ctx: RequestContext, id: string, meta: Meta): Promise<Groups> {
    return this.run(ctx, ['organization.manage'], meta, async (trx) => {
      await lockCompany(trx, ctx);
      const { rows } = await sql`select 1 from org.team where id = ${id} and archived_at is null`.execute(trx);
      if (rows.length === 0) return null;
      await sql`update iam.role_assignment set revoked_at = now() where scope_type = 'team' and scope_id = ${id} and revoked_at is null`.execute(trx);
      await sql`update org.team_member set valid_during = daterange(lower(valid_during), current_date)
                where team_id = ${id} and valid_during @> current_date`.execute(trx);
      await sql`update org.team set archived_at = now() where id = ${id}`.execute(trx);
      await writeAudit(trx, ctx, { action: 'group.archived', resourceType: 'team', resourceId: id, ...meta });
      return this.load(trx);
    });
  }

  // ------------------------------------------------------------------ interne
  /** Écrit la différence entre l'état actuel et l'état voulu ; `null` : ni les personnes ni les chefs d'équipe ne changent. */
  private async apply(trx: Trx, ctx: RequestContext, groupId: string, was: Current, dto: SaveGroupDto, meta: Meta) {
    const added = (now: string[], before: string[]) => now.filter((id) => !before.includes(id));
    const newMembers = added(dto.memberIds, was.members);
    const oldMembers = added(was.members, dto.memberIds);
    const newLeaders = added(dto.leaderIds, was.leaders);
    const oldLeaders = added(was.leaders, dto.leaderIds);
    if (newMembers.length + oldMembers.length + newLeaders.length + oldLeaders.length === 0) return null;

    await this.assertPeople(trx, 'memberIds', newMembers);
    const accounts = await this.assertPeople(trx, 'leaderIds', newLeaders);
    if ([...accounts.values()].some((m) => m === null)) {
      throw apiError.conflict('leader_without_account', 'Un chef d\'équipe doit avoir un compte.');
    }
    await this.assertNoSelfGrant(trx, ctx, dto.leaderIds, newMembers.length + newLeaders.length > 0);

    if (oldMembers.length > 0) {
      await sql`update org.team_member set valid_during = daterange(lower(valid_during), current_date)
                where team_id = ${groupId} and employee_id in (${sql.join(oldMembers)}) and valid_during @> current_date`.execute(trx);
    }
    if (newMembers.length > 0) {
      await sql`insert into org.team_member (company_id, team_id, employee_id)
                select ${ctx.companyId}, ${groupId}, id from unnest(${newMembers}::uuid[]) as id`.execute(trx);
    }
    if (oldLeaders.length > 0) {
      await sql`update iam.role_assignment ra set revoked_at = now() from iam.role r, hr.employee e
                where r.id = ra.role_id and r.is_system and r.code = 'team_leader' and e.membership_id = ra.membership_id
                  and e.id in (${sql.join(oldLeaders)}) and ra.scope_type = 'team' and ra.scope_id = ${groupId} and ra.revoked_at is null`.execute(trx);
    }
    if (newLeaders.length > 0) {
      await sql`insert into iam.role_assignment (company_id, membership_id, role_id, scope_type, scope_id, granted_by_membership_id)
                select ${ctx.companyId}, e.membership_id, r.id, 'team', ${groupId}, ${ctx.membershipId}
                from hr.employee e, iam.role r
                where e.id in (${sql.join(newLeaders)}) and r.is_system and r.code = 'team_leader'`.execute(trx);
    }
    // Un droit donné ou retiré se lit dans le journal avec le nom de la personne.
    for (const [action, ids] of [['group.leader_added', newLeaders], ['group.leader_removed', oldLeaders]] as const) {
      for (const id of ids) await writeAudit(trx, ctx, { action, resourceType: 'employee', resourceId: id, ...meta, details: { group: groupId } });
    }
    await announceGroupChange(trx, { groupId, leaders: dto.leaderIds, members: dto.memberIds, newLeaders, newMembers });
    return { membersAdded: newMembers.length, membersRemoved: oldMembers.length };
  }

  /** Personnes de l'entreprise, présentes ; renvoie leur compte. */
  private async assertPeople(trx: Trx, field: string, ids: string[]): Promise<Map<string, string | null>> {
    if (ids.length === 0) return new Map();
    const { rows } = await sql<{ id: string; membership_id: string | null }>`
      select id, platform.current_member(membership_id) as membership_id from hr.employee where id in (${sql.join(ids)}) and status <> 'archived' order by id for update`.execute(trx);
    if (rows.length !== ids.length) throw apiError.invalidField(field, 'exists');
    return new Map(rows.map((r) => [r.id, r.membership_id]));
  }

  /** On ne se donne pas à soi-même un droit que l'on n'a pas : ni en se nommant, ni en ajoutant des personnes à son groupe. */
  private async assertNoSelfGrant(trx: Trx, ctx: RequestContext, leaders: string[], grants: boolean): Promise<void> {
    if (!grants || leaders.length === 0) return;
    const { rows } = await sql`
      select 1 from hr.employee e
      where e.membership_id = ${ctx.membershipId} and e.id in (${sql.join(leaders)}) and exists (
        select 1 from iam.role r join iam.role_permission rp on rp.role_id = r.id
        where r.is_system and r.code = 'team_leader' and rp.permission_code in ('attendance.approve', 'leave.review')
          and not iam.can_company(${ctx.membershipId}, rp.permission_code))`.execute(trx);
    if (rows.length > 0) throw apiError.permissionDenied();
  }

  private async current(trx: Trx, id: string): Promise<Current> {
    const { rows: [r] } = await sql<Current>`
      select array(select tm.employee_id::text from org.team_member tm where tm.team_id = ${id} and tm.valid_during @> current_date) as members,
             array(select e.id::text from iam.role_assignment ra join iam.role r on r.id = ra.role_id and r.is_system and r.code = 'team_leader'
                   join hr.employee e on e.membership_id = ra.membership_id
                   where ra.scope_type = 'team' and ra.scope_id = ${id} and ra.revoked_at is null) as leaders`.execute(trx);
    return r;
  }

  private async load(trx: Trx): Promise<Groups> {
    const people = sql`coalesce(json_agg(json_build_object('id', e.id, 'firstName', e.first_name, 'lastName', e.last_name, 'jobTitle', e.job_title)
      order by e.last_name, e.first_name, e.id), '[]'::json)`;
    const { rows: items } = await sql<Group>`
      select t.id, t.name,
             (select ${people} from org.team_member tm join hr.employee e on e.id = tm.employee_id
              where tm.team_id = t.id and tm.valid_during @> current_date) as members,
             (select ${people} from iam.role_assignment ra join iam.role r on r.id = ra.role_id and r.is_system and r.code = 'team_leader'
              join hr.employee e on e.membership_id = ra.membership_id
              where ra.scope_type = 'team' and ra.scope_id = t.id and ra.revoked_at is null) as leaders
      from org.team t where t.archived_at is null order by lower(t.name), t.id`.execute(trx);
    const { rows } = await sql`select 1 from iam.disabled_role d join iam.role r on r.id = d.role_id where r.is_system and r.code = 'team_leader'`.execute(trx);
    return { leadersActive: rows.length === 0, items };
  }

  /** Un groupe peut réunir n'importe qui dans l'entreprise : un droit limité à un département ne suffit pas. `null` : introuvable. */
  private async run(ctx: RequestContext, permissions: string[], meta: Meta, action: (trx: Trx) => Promise<Groups | null>): Promise<Groups> {
    const result = await this.db.withContext(ctx, async (trx) => {
      const { rows } = await sql<{ allowed: boolean }>`
        select bool_or(iam.can_company(${ctx.membershipId}, p)) as allowed from unnest(${permissions}::text[]) as p`.execute(trx);
      if (rows[0].allowed) return action(trx);
      await writeAudit(trx, ctx, { action: 'access.denied', outcome: 'denied', ...meta, details: { permission: permissions.join(' | '), reason: 'out_of_scope' } });
      return 'denied' as const;
    }).catch((e) => { throw mapPgError(e); });
    if (result === 'denied') throw apiError.permissionDenied();
    if (result === null) throw apiError.resourceNotFound();
    return result;
  }
}
