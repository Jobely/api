import { DatabaseError } from 'pg';
import { apiError } from './api-error';

/** Refus de billing.quote_change et billing.set_cancellation : le message SQL est le code stable. */
const SUBSCRIPTION_ERRORS: Record<string, string> = {
  no_active_subscription: 'Aucun abonnement en cours.',
  subscription_suspended: 'Abonnement suspendu : contactez Jobely.',
  already_renewed: 'La période suivante est déjà payée.',
  already_on_plan: 'Cette formule est déjà la vôtre.',
  plan_unavailable: 'Cette formule n\'est pas proposée.',
  region_unavailable: 'L\'abonnement n\'est pas encore proposé dans votre pays.',
  invoice_not_payable: 'Cette demande de paiement n\'est plus valable.',
  payment_in_progress: 'Une page de paiement est déjà en cours d\'ouverture.',
  company_deletion_planned: 'Cette entreprise va être supprimée : annulez la suppression avant de payer.',
  price_unavailable: 'Cette formule n\'a pas de prix pour cette période.',
};

/** Traduit les erreurs métier levées par PostgreSQL (codes JB…, unicité, clés étrangères) ; sinon renvoie l'erreur telle quelle. */
export function mapPgError(e: unknown): unknown {
  if (!(e instanceof DatabaseError)) return e;
  switch (e.code) {
    case 'JB001': return apiError.subscriptionRestricted();
    case 'JB002': return apiError.employeeLimitReached();
    case 'JB011': return apiError.lastOwner();
    case 'JB013': return apiError.invalidField('groupRoles', 'notForThisExtent');
    case 'JB014': return apiError.conflict('right_needs_whole_company', 'Un de ces droits vaut pour toute l\'entreprise : il ne se donne pas sur un groupe.');
    case 'JB020': return apiError.invitationInvalid();
    case 'JB021': return apiError.alreadyMember();
    case 'JB030': return apiError.conflict(e.message, SUBSCRIPTION_ERRORS[e.message] ?? 'Changement impossible.');
    case 'JB040': return apiError.conflict('period_closed', 'Ce mois est clôturé.');
    case 'JB041': return apiError.timeEntryNotEditable();
    case 'JB042': return apiError.selfReviewForbidden();
    case 'JB043': return apiError.conflict('period_has_pending', 'Il reste des heures à confirmer.');
    case 'JB044': return apiError.conflict('period_not_ended', 'Ce mois n\'est pas terminé.');
    case 'JB045': return apiError.conflict('period_not_closed', 'Ce mois n\'est pas clôturé.');
    case 'JB046': return apiError.permissionDenied();
    case 'JB047': return apiError.invalidField('categoryIds', 'categoryNotOffered');
    case 'JB050': return apiError.conflict('leave_balance_insufficient', 'Solde de congés insuffisant.');
    case 'JB052': return apiError.conflict('leave_not_actionable', 'Cette demande a déjà été traitée ou ne peut plus être annulée ainsi.');
    case 'JB053': return apiError.invalidField('start', 'leaveTooOld');
    case 'JB054': return apiError.invalidField('end', 'noCountedDay');
    case 'JB055': return apiError.invalidField('typeId', 'exists');
    case 'JB056': return apiError.conflict('own_leave_forbidden', 'Votre demande doit être traitée par quelqu\'un d\'autre.');
    case 'JB057': return apiError.conflict('year_not_ended', 'Cette année n\'est pas terminée.');
    case 'JB060': return apiError.ownPay();
    case 'JB061': return apiError.secondPersonRequired();
    case 'JB062': return apiError.payValidated();
    case 'JB066': return apiError.conflict('contribution_ended', 'Cette cotisation est arrêtée.');
    case 'JB067': return apiError.payNotValidated();
    case 'JB065': return apiError.permissionDenied();
    case 'JB070': return apiError.conflict('data_request_closed', 'Cette demande a déjà été traitée ou retirée.');
    case 'JB071': return apiError.ownDataRequest();
    case 'JB051': return apiError.conflict('own_balance_forbidden', 'Votre solde doit être corrigé par quelqu\'un d\'autre.');
  }
  switch (e.constraint) {
    case 'employee_company_id_employee_number_key': return apiError.employeeNumberTaken();
    case 'employee_company_id_establishment_id_fkey': return apiError.invalidField('establishmentId', 'exists');
    case 'employee_company_id_primary_department_id_fkey': return apiError.invalidField('departmentId', 'exists');
    case 'employee_check': return apiError.invalidField('leftOn', 'notBeforeHiredOn');
    case 'plan_code_key':
    case 'price_region_code_key': return apiError.conflict('code_taken', 'Ce code est déjà utilisé.');
    case 'price_region_currency_fkey': return apiError.invalidField('currency', 'exists');
    case 'price_region_country_pkey': return apiError.conflict('country_in_other_region', 'Un pays de la liste appartient déjà à une autre région.');
    case 'settings_default_region_id_fkey': return apiError.invalidField('defaultRegionId', 'exists');
    case 'time_entry_no_overlap': return apiError.conflict('time_entry_overlap', 'Des heures sont déjà déclarées sur cette plage.');
    case 'work_category_active_name': return apiError.conflict('work_category_name_taken', 'Une catégorie de travail porte déjà ce nom.');
    case 'leave_request_no_overlap': return apiError.conflict('leave_overlap', 'Une absence existe déjà sur ces dates.');
    case 'leave_event_reason': return apiError.invalidField('reason', 'required');
    case 'data_request_open_field': return apiError.conflict('data_request_pending', 'Une demande est déjà en attente pour cette information.');
    case 'team_active_name': return apiError.conflict('group_name_taken', 'Un groupe porte déjà ce nom.');
    case 'role_company_name': return apiError.conflict('responsibility_name_taken', 'Une responsabilité porte déjà ce nom.');
    case 'leave_type_active_name': return apiError.conflict('leave_type_name_taken', 'Un type d\'absence porte déjà ce nom.');
    case 'holiday_calendar_id_holiday_on_key': return apiError.conflict('holiday_exists', 'Ce jour férié est déjà enregistré.');
    case 'invitation_open_email': return apiError.emailUnavailable();
  }
  return e;
}
