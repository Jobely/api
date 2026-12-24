import { ConflictException, ForbiddenException, HttpException, HttpStatus, NotFoundException, UnauthorizedException } from '@nestjs/common';

/**
 * Erreurs métier : un code stable lisible par l'application mobile
 * (traduit côté Flutter via AppFailure) ; jamais de détail technique.
 */
export const apiError = {
  invalidCredentials: () => new UnauthorizedException({ code: 'invalid_credentials', message: 'Identifiants incorrects.' }),
  invalidRefreshToken: () => new UnauthorizedException({ code: 'invalid_refresh_token', message: 'Session invalide.' }),
  refreshReuse: () => new UnauthorizedException({ code: 'refresh_reuse_detected', message: 'Session révoquée par sécurité.' }),
  rateLimited: () => new HttpException({ code: 'rate_limited', message: 'Trop de tentatives.' }, HttpStatus.TOO_MANY_REQUESTS),
  accountNotActive: () => new ForbiddenException({ code: 'account_not_active', message: 'Compte non actif.' }),
  noCompany: () => new ForbiddenException({ code: 'no_active_company', message: 'Aucune entreprise active.' }),
  sessionRevoked: () => new UnauthorizedException({ code: 'session_revoked', message: 'Session expirée ou révoquée.' }),
  permissionDenied: () => new ForbiddenException({ code: 'permission_denied', message: 'Action non autorisée.' }),
  moduleNotIncluded: () => new ForbiddenException({ code: 'module_not_included', message: 'Module non inclus dans la formule.' }),
  subscriptionRestricted: () => new HttpException({ code: 'subscription_restricted', message: 'Essai terminé ou abonnement inactif.' }, HttpStatus.PAYMENT_REQUIRED),
  employeeNotFound: () => new NotFoundException({ code: 'employee_not_found', message: 'Collaborateur introuvable.' }),
  emailUnavailable: () => new ConflictException({ code: 'email_unavailable', message: 'Adresse indisponible.' }),
};
