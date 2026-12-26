import { Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import { writeAudit } from '../audit/audit';
import { assertRecentPassword } from '../auth/recent-password';
import { apiError } from '../common/api-error';
import { shownName } from '../common/lang';
import { DbService, Trx } from '../database/db.service';
import type { RequestContext } from '../database/request-context';
import type { DocumentLang } from '../payroll/dto/payout.dto';
import { PayMonthService } from '../payroll/pay-month.service';
import { PersonalData, renderExport } from './data-export-pdf';
import { EXPORT_LABELS } from './data-export-labels';

interface Meta { ip?: string; userAgent?: string }

/**
 * Tout ce que Jobely enregistre sur la personne connectée, et sur elle seule : chaque requête part de son compte ou de sa fiche.
 * Possible même si l'abonnement de l'entreprise est terminé. Rien n'est conservé.
 */
@Injectable()
export class DataExportService {
  constructor(private readonly db: DbService, private readonly pays: PayMonthService) {}

  export(ctx: RequestContext, lang: DocumentLang, meta: Meta): Promise<{ name: string; content: Buffer }> {
    // Les noms fournis par Jobely suivent la langue du document, pas celle du téléphone.
    return this.db.withContext({ ...ctx, lang }, async (trx) => {
      await assertRecentPassword(trx, ctx);
      const data = await this.load(trx, ctx);
      await writeAudit(trx, ctx, { action: 'account.data_exported', resourceType: 'employee', resourceId: data.employeeId, ...meta });
      return data;
    }, { allowInactiveSubscription: true }).then(async (data) => ({
      name: `${EXPORT_LABELS[lang].file}-${data.today}.pdf`, content: await renderExport(data, lang),
    }));
  }

  private async load(trx: Trx, ctx: RequestContext): Promise<PersonalData & { employeeId: string }> {
    const { rows: [person] } = await sql<PersonalData['person'] & { employeeId: string; company: string; today: string; zone: string }>`
      select e.id as "employeeId", c.display_name as company, z.zone, to_char(now() at time zone z.zone, 'YYYY-MM-DD') as today,
             e.first_name as "firstName", e.last_name as "lastName", e.job_title as "jobTitle", e.work_email as "workEmail", e.work_phone as "workPhone",
             e.employee_number as "employeeNumber", e.hired_on::text as "hiredOn", e.left_on::text as "leftOn", d.name as department,
             array(select g.name from org.team_member tm join org.team g on g.id = tm.team_id
                   where tm.employee_id = e.id and tm.valid_during @> current_date and g.archived_at is null order by lower(g.name)) as groups,
             array(select distinct ${shownName('role', 'r')} from iam.role_assignment a join iam.role r on r.id = a.role_id
                   where a.membership_id = e.membership_id and a.revoked_at is null and r.code <> 'employee' order by 1) as roles
      from hr.employee e join platform.company c on c.id = e.company_id
      cross join lateral (select app.safe_timezone(c.default_timezone) as zone) z
      left join org.department d on d.id = e.primary_department_id and d.company_id = e.company_id
      where e.membership_id = ${ctx.membershipId}`.execute(trx);
    if (!person) throw apiError.employeeNotFound();
    const id = person.employeeId;
    const local = (column: string) => sql`to_char(${sql.ref(column)} at time zone ${person.zone}, 'YYYY-MM-DD HH24:MI')`;

    const agreed = (purpose: string) => sql`(select c.version || ' (' || to_char(c.recorded_at at time zone ${person.zone}, 'YYYY-MM-DD') || ')'
      from platform.consent_record c where c.user_id = ${ctx.userId} and c.purpose = ${purpose} order by c.recorded_at desc limit 1)`;
    const { rows: [account] } = await sql<PersonalData['account']>`
      select u.email, u.email_verified_at is not null as confirmed, to_char(u.created_at at time zone ${person.zone}, 'YYYY-MM-DD') as since,
             coalesce(${agreed('privacy_policy')}, (select i.privacy_policy_version from platform.invitation i
               where i.employee_id = ${id} and i.accepted_at is not null order by i.accepted_at desc limit 1)) as policy, ${agreed('terms')} as terms
      from platform.user_account u where u.id = ${ctx.userId}`.execute(trx);
    const { rows: hours } = await sql<PersonalData['hours'][number]>`
      select to_char(v.started_at at time zone v.timezone, 'YYYY-MM-DD') as date, to_char(v.started_at at time zone v.timezone, 'HH24:MI') as start,
             to_char(v.ended_at at time zone v.timezone, 'HH24:MI') as end, v.break_minutes as "breakMinutes", t.declared_minutes as minutes,
             t.status, t.is_cancelled as cancelled, v.activity, v.comment,
             array(select app.shown_text('work.' || w.code, c.name) from unnest(v.category_ids, v.category_names) with ordinality c (id, name, pos)
                   left join worktime.work_category w on w.id = c.id order by c.pos) as categories
      from worktime.time_entry t join worktime.time_entry_version v on v.time_entry_id = t.id and v.version_no = t.current_version_no
      where t.employee_id = ${id} order by v.started_at desc, t.id`.execute(trx);
    const { rows: leaves } = await sql<PersonalData['leaves'][number]>`
      select r.starts_on::text as start, r.ends_on::text as end, r.quantity::float8 as days, r.status, r.comment, r.decision_comment as answer, ${shownName('leave', 't')} as type
      from absence.leave_request r join absence.leave_type t on t.id = r.leave_type_id where r.employee_id = ${id} order by r.starts_on desc, r.id`.execute(trx);
    const { rows: balances } = await sql<PersonalData['balances'][number]>`
      select ${shownName('leave', 't')} as type, b.balance::float8 as days from absence.leave_balance b join absence.leave_type t on t.id = b.leave_type_id
      where b.employee_id = ${id} order by t.sort_order, 1`.execute(trx);
    const { rows: movements } = await sql<PersonalData['movements'][number]>`
      select l.effective_on::text as date, ${shownName('leave', 't')} as type, l.quantity::float8 as days, case when l.is_departure then 'departure' else l.entry_type end as kind,
             case when l.entry_type = 'reversal' then app.shown_text('reason.departure', l.reason) when not l.is_departure then l.reason end as reason
      from absence.leave_ledger_entry l join absence.leave_type t on t.id = l.leave_type_id
      where l.employee_id = ${id} order by l.effective_on desc, l.created_at desc`.execute(trx);
    const { rows: requests } = await sql<PersonalData['requests'][number]>`
      select to_char(r.received_at at time zone ${person.zone}, 'YYYY-MM-DD') as date, r.field, r.value, r.message, r.answer, r.status
      from platform.data_request r where r.employee_id = ${id} order by r.received_at desc, r.id`.execute(trx);
    const { rows: devices } = await sql<PersonalData['devices'][number]>`
      select label, ip, ${local('d.at')} as at from (
        select distinct on (s.token_family) s.device_label as label, host(s.ip_address) as ip, greatest(s.last_seen_at, s.created_at) as at
        from platform.device_session s where s.user_id = ${ctx.userId} and s.revoked_at is null and s.expires_at > now()
        order by s.token_family, s.created_at desc) d order by d.at desc`.execute(trx);
    const { rows: logins } = await sql<PersonalData['logins'][number]>`
      select ${local('l.occurred_at')} as at, l.kind, l.device_label as label, host(l.ip_address) as ip
      from platform.login_event l where l.user_id = ${ctx.userId} order by l.id desc`.execute(trx);
    const { rows: assistant } = await sql<PersonalData['assistant'][number]>`
      select ${local('m.created_at')} as at, m.role = 'user' as mine, m.content as text
      from platform.ai_message m join platform.ai_conversation c on c.id = m.conversation_id
      where c.membership_id = ${ctx.membershipId} order by m.seq`.execute(trx);
    const pays = await this.pays.ownHistory(trx, ctx, id);
    return { employeeId: id, company: person.company, today: person.today, person, account, hours, leaves, balances, movements, pays, requests, devices, logins, assistant };
  }
}
