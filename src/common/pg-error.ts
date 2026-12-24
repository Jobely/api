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
    case 'invitation_open_email': return apiError.emailUnavailable();
  }
  return e;
}
