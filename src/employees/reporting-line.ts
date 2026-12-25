import { sql } from 'kysely';
import type { Trx } from '../database/db.service';
import type { RequestContext } from '../database/request-context';

/**
 * Responsable direct et rôle « team_leader » vont ensemble : le rôle ne porte que sur les subordonnés directs,
 * et disparaît avec le dernier d'entre eux. L'appelant doit avoir verrouillé l'entreprise (lockCompany).
 */
export async function setReportingLine(trx: Trx, ctx: RequestContext, employeeId: string, managerId: string | null): Promise<void> {
  const previous = await closeLines(trx, sql`employee_id = ${employeeId}`);
  if (managerId) {
    await sql`insert into org.reporting_line (company_id, employee_id, manager_employee_id)
      values (${ctx.companyId}, ${employeeId}, ${managerId})`.execute(trx);
  }
  await syncTeamLeaders(trx, ctx, [...previous, ...(managerId ? [managerId] : [])]);
}

/** Départ : ni responsable, ni subordonnés. */
export async function endReportingLines(trx: Trx, ctx: RequestContext, employeeId: string): Promise<void> {
  const managers = await closeLines(trx, sql`(employee_id = ${employeeId} or manager_employee_id = ${employeeId})`);
  await syncTeamLeaders(trx, ctx, managers);
}

async function closeLines(trx: Trx, where: ReturnType<typeof sql>): Promise<string[]> {
  const { rows } = await sql<{ manager_employee_id: string }>`
    update org.reporting_line set valid_during = daterange(lower(valid_during), current_date)
    where ${where} and valid_during @> current_date returning manager_employee_id`.execute(trx);
  return rows.map((r) => r.manager_employee_id);
}

async function syncTeamLeaders(trx: Trx, ctx: RequestContext, employeeIds: string[]): Promise<void> {
  for (const id of new Set(employeeIds)) {
    await sql`
      update iam.role_assignment ra set revoked_at = now()
      from iam.role r, hr.employee e
      where r.id = ra.role_id and r.is_system and r.code = 'team_leader' and e.id = ${id} and ra.membership_id = e.membership_id
        and ra.revoked_at is null
        and not exists (select 1 from org.reporting_line l where l.manager_employee_id = e.id and l.valid_during @> current_date)`.execute(trx);
    await sql`
      insert into iam.role_assignment (company_id, membership_id, role_id, scope_type, granted_by_membership_id)
      select e.company_id, e.membership_id, r.id, 'company', ${ctx.membershipId}
      from hr.employee e, iam.role r
      where e.id = ${id} and e.membership_id is not null and r.is_system and r.code = 'team_leader'
        and exists (select 1 from org.reporting_line l where l.manager_employee_id = e.id and l.valid_during @> current_date)
        and not exists (select 1 from iam.role_assignment ra
                        where ra.membership_id = e.membership_id and ra.role_id = r.id and ra.revoked_at is null)`.execute(trx);
  }
}
