import { sql } from 'kysely';
import type { PermissionCode } from '../auth/permission.guard';
import type { Trx } from '../database/db.service';

export type NotificationKind =
  | 'hours.to_review' | 'hours.disputed' | 'hours.correction_requested' | 'hours.entered_for_you' | 'hours.changed_for_you'
  | 'leave.requested' | 'leave.declared' | 'leave.withdrawn' | 'leave.approved' | 'leave.rejected' | 'leave.cancelled' | 'leave.entered_for_you'
  | 'pay.prepared' | 'pay.validated' | 'pay.payout'
  | 'team.manager_changed' | 'team.member_assigned' | 'team.role_granted'
  | 'team.data_requested' | 'team.data_answered'
  | 'team.invitation_accepted' // déclencheur SQL
  | 'team.account_deleted' | 'company.deletion_planned' | 'company.deletion_cancelled' // fonctions SQL ; « company » n'est jamais coupé
  | 'security.new_login' | 'security.mfa_required' | 'security.mfa_reset' // fonctions SQL ; jamais coupées
  | 'reminder.hours_missing' | 'reminder.hours_to_review' | 'reminder.leave_to_review' | 'reminder.month_to_close'; // platform.send_reminders

/** Début du code d'un événement : ce que chacun peut couper sur son téléphone. */
export const NOTIFICATION_CATEGORIES = ['hours', 'leave', 'pay', 'team', 'reminder'] as const;
export type NotificationCategory = (typeof NOTIFICATION_CATEGORIES)[number];

/** Rien d'autre n'est accepté par la base : ni montant, ni motif, ni type d'absence. */
export interface NotificationData { date?: string; month?: string; start?: string; end?: string; roles?: string[] }

/** `reviewersOf` : les chefs d'équipe de la personne, sinon tous ceux qui ont ce droit sur la personne. */
type Recipients = { employee: string } | { reviewersOf: string; permission: PermissionCode } | { holdersOf: PermissionCode };

export interface NewNotification {
  to: Recipients;
  kind: NotificationKind;
  /** Personne dont il est question, si ce n'est pas le destinataire. */
  about?: string;
  subjectId?: string;
  data?: NotificationData;
  /** Une seule notification non lue par groupe : les suivantes la rafraîchissent. */
  group?: string;
}

/** Prévient, dans la transaction de l'opération. L'auteur de l'action n'est jamais prévenu. */
export async function notify(trx: Trx, n: NewNotification): Promise<void> {
  const to = 'employee' in n.to ? sql`(select array_agg(e.membership_id) from hr.employee e where e.id = ${n.to.employee})`
    : 'reviewersOf' in n.to ? sql`platform.reviewers_of(${n.to.reviewersOf}, ${n.to.permission})`
      : sql`platform.holders_of(${n.to.holdersOf})`;
  await sql`select platform.notify(${to}, ${n.kind}, ${n.about ?? null}::uuid, ${n.subjectId ?? null}::uuid, ${JSON.stringify(n.data ?? {})}::jsonb, ${n.group ?? null})`.execute(trx);
}

/** L'utilisateur vient d'agir : ses notifications à ce sujet n'ont plus d'objet. */
export async function readOwn(trx: Trx, kinds: NotificationKind[], match: { subjectId?: string; group?: string }): Promise<void> {
  await sql`update platform.notification set read_at = now()
    where read_at is null and kind in (${sql.join(kinds)})
      and ${match.subjectId ? sql`subject_id = ${match.subjectId}` : sql`group_key = ${match.group ?? ''}`}`.execute(trx);
}

/** Demande traitée : lue pour toutes les personnes prévenues. */
export async function settleForAll(trx: Trx, kind: NotificationKind, subjectId: string): Promise<void> {
  await sql`select platform.settle_notifications(${kind}, ${subjectId})`.execute(trx);
}

/** Retire une notification dont le sujet n'est plus visible du destinataire. */
export async function dropNotifications(trx: Trx, kind: NotificationKind, subjectId: string): Promise<void> {
  await sql`select platform.drop_notifications(${kind}, ${subjectId})`.execute(trx);
}
