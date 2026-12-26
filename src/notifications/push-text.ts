import type { NotificationKind } from './notify';

export type PushLocale = 'fr' | 'en';

const VALIDATE_HOURS = { fr: 'Des heures attendent votre validation.', en: 'Hours are waiting for your approval.' };
const REVIEW_HOURS = { fr: 'Vos heures sont à revoir.', en: 'Your hours need another look.' };
const HOURS_CHANGED = { fr: 'Vos heures ont été mises à jour.', en: 'Your hours were updated.' };
const TEAM_ABSENCE = { fr: 'Une absence a changé dans votre équipe.', en: 'An absence changed in your team.' };
const LEAVE_ANSWER = { fr: 'Votre demande d\'absence a reçu une réponse.', en: 'Your absence request has an answer.' };
const LEAVE_CHANGED = { fr: 'Vos absences ont été mises à jour.', en: 'Your absences were updated.' };
const PAY_CHANGED = { fr: 'Votre paie a été mise à jour.', en: 'Your pay was updated.' };

/** Visible sur l'écran verrouillé et transmis par Google et Apple : ni nom, ni date, ni montant, ni sens de la décision. */
const TEXTS: Record<NotificationKind, Record<PushLocale, string>> = {
  'hours.to_review': VALIDATE_HOURS,
  'hours.disputed': REVIEW_HOURS,
  'hours.correction_requested': REVIEW_HOURS,
  'hours.entered_for_you': HOURS_CHANGED,
  'hours.changed_for_you': HOURS_CHANGED,
  'leave.requested': { fr: 'Une demande d\'absence attend votre réponse.', en: 'An absence request is waiting for your answer.' },
  'leave.declared': TEAM_ABSENCE,
  'leave.withdrawn': TEAM_ABSENCE,
  'leave.approved': LEAVE_ANSWER,
  'leave.rejected': LEAVE_ANSWER,
  'leave.cancelled': LEAVE_CHANGED,
  'leave.entered_for_you': LEAVE_CHANGED,
  'pay.prepared': { fr: 'Des paies sont prêtes à valider.', en: 'Pay is ready for approval.' },
  'pay.validated': PAY_CHANGED,
  'pay.payout': PAY_CHANGED,
  'team.manager_changed': { fr: 'Vous avez un nouveau chef d\'équipe.', en: 'You have a new team leader.' },
  'team.member_assigned': { fr: 'Une personne a rejoint votre équipe.', en: 'Someone joined your team.' },
  'team.role_granted': { fr: 'Vous avez une nouvelle responsabilité.', en: 'You have a new responsibility.' },
  'team.data_requested': { fr: 'Une demande de correction attend votre réponse.', en: 'A correction request is waiting for your answer.' },
  'team.data_answered': { fr: 'Votre demande de correction a reçu une réponse.', en: 'Your correction request has an answer.' },
  'reminder.hours_missing': { fr: 'Pensez à déclarer vos heures.', en: 'Remember to log your hours.' },
  'reminder.hours_to_review': VALIDATE_HOURS,
  'reminder.leave_to_review': { fr: 'Des demandes d\'absence attendent votre réponse.', en: 'Absence requests are waiting for your answer.' },
  'reminder.month_to_close': { fr: 'Un mois est à clôturer.', en: 'A month is ready to be closed.' },
  'security.new_login': { fr: 'Nouvelle connexion à votre compte. Si ce n\'est pas vous, ouvrez Jobely.', en: 'New sign-in to your account. If it wasn\'t you, open Jobely.' },
  'security.mfa_required': { fr: 'Votre entreprise vous demande de mieux protéger votre compte.', en: 'Your company asks you to better protect your account.' },
  'security.mfa_reset': { fr: 'La protection de votre compte a été réinitialisée.', en: 'Your account protection was reset.' },
  'team.account_deleted': { fr: 'Une personne a supprimé son compte.', en: 'Someone deleted their account.' },
  'company.deletion_planned': { fr: 'Information importante sur votre entreprise : ouvrez Jobely.', en: 'Important information about your company: open Jobely.' },
  'company.deletion_cancelled': { fr: 'Information importante sur votre entreprise : ouvrez Jobely.', en: 'Important information about your company: open Jobely.' },
  'team.invitation_accepted': { fr: 'Une invitation a été acceptée.', en: 'An invitation was accepted.' },
};

export const pushText = (kinds: NotificationKind[], locale: PushLocale): { title: string; body: string } => ({
  title: 'Jobely',
  body: kinds.length === 1 ? TEXTS[kinds[0]][locale]
    : locale === 'fr' ? `Vous avez ${kinds.length} nouvelles notifications.` : `You have ${kinds.length} new notifications.`,
});
