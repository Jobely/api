import { DatabaseError } from 'pg';
import { apiError } from './api-error';

/** Traduit les erreurs métier levées par PostgreSQL (codes JB…, unicité, clés étrangères) ; sinon renvoie l'erreur telle quelle. */
export function mapPgError(e: unknown): unknown {
  if (!(e instanceof DatabaseError)) return e;
  switch (e.code) {
    case 'JB001': return apiError.subscriptionRestricted();
    case 'JB002': return apiError.employeeLimitReached();
    case 'JB011': return apiError.lastOwner();
    case 'JB020': return apiError.invitationInvalid();
    case 'JB021': return apiError.alreadyMember();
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
    case 'invitation_open_email': return apiError.emailUnavailable();
  }
  return e;
}
