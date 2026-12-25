import { BadGatewayException, BadRequestException, ConflictException, ForbiddenException, HttpException, HttpStatus, NotFoundException, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';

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
  passwordChangeRequired: () => new ForbiddenException({ code: 'password_change_required', message: 'Choisissez votre mot de passe avant de continuer.' }),
  temporaryPasswordExpired: () => new ForbiddenException({ code: 'temporary_password_expired', message: 'Mot de passe provisoire expiré.' }),
  currentPasswordInvalid: () => new BadRequestException({ code: 'current_password_invalid', message: 'Mot de passe actuel incorrect.' }),
  noCompany: () => new ForbiddenException({ code: 'no_active_company', message: 'Aucune entreprise active.' }),
  sessionRevoked: () => new UnauthorizedException({ code: 'session_revoked', message: 'Session expirée ou révoquée.' }),
  permissionDenied: () => new ForbiddenException({ code: 'permission_denied', message: 'Action non autorisée.' }),
  moduleNotIncluded: () => new ForbiddenException({ code: 'module_not_included', message: 'Module non inclus dans la formule.' }),
  subscriptionRestricted: () => new HttpException({ code: 'subscription_restricted', message: 'Essai terminé ou abonnement inactif.' }, HttpStatus.PAYMENT_REQUIRED),
  employeeNotFound: () => new NotFoundException({ code: 'employee_not_found', message: 'Collaborateur introuvable.' }),
  employeeLimitReached: () => new ConflictException({ code: 'employee_limit_reached', message: 'Limite de collaborateurs de la formule atteinte.' }),
  employeeNumberTaken: () => new ConflictException({ code: 'employee_number_taken', message: 'Matricule déjà utilisé.' }),
  employeeArchived: () => new ConflictException({ code: 'employee_archived', message: 'Collaborateur archivé.' }),
  cannotArchiveSelf: () => new ForbiddenException({ code: 'cannot_archive_self', message: 'Vous ne pouvez pas archiver votre propre fiche.' }),
  ownerProtected: () => new ForbiddenException({ code: 'owner_protected', message: 'Seul un propriétaire peut archiver un propriétaire.' }),
  lastOwner: () => new ConflictException({ code: 'last_owner', message: 'L\'entreprise doit conserver au moins un propriétaire.' }),
  employeeNotArchived: () => new ConflictException({ code: 'employee_not_archived', message: 'Ce collaborateur n\'est pas archivé.' }),
  alreadyMember: () => new ConflictException({ code: 'already_member', message: 'Cette personne a déjà un compte dans l\'entreprise.' }),
  invitationInvalid: () => new NotFoundException({ code: 'invitation_invalid', message: 'Invitation invalide, expirée ou annulée.' }),
  privacyPolicyChanged: () => new ConflictException({ code: 'privacy_policy_changed', message: 'La politique de confidentialité a changé : relisez-la avant de continuer.' }),
  emailDeliveryFailed: () => new BadGatewayException({ code: 'email_delivery_failed', message: 'L\'e-mail n\'a pas pu être envoyé ; l\'invitation est annulée.' }),
  notConfigured: (code: 'invitation_not_configured' | 'email_not_configured' | 'admin_not_configured' | 'payment_not_configured' | 'contact_not_configured') => new ServiceUnavailableException({ code, message: 'Service non configuré.' }),
  paymentProviderUnavailable: () => new BadGatewayException({ code: 'payment_provider_unavailable', message: 'Le service de paiement ne répond pas.' }),
  invalidSignature: () => new BadRequestException({ code: 'invalid_signature', message: 'Signature invalide.' }),
  timeEntryNotFound: () => new NotFoundException({ code: 'time_entry_not_found', message: 'Déclaration introuvable.' }),
  timeEntryChanged: () => new ConflictException({ code: 'time_entry_changed', message: 'Cette déclaration vient d\'être modifiée : rechargez-la.' }),
  timeEntryNotEditable: () => new ConflictException({ code: 'time_entry_not_editable', message: 'Cette déclaration ne peut plus être modifiée ainsi.' }),
  selfReviewForbidden: () => new ForbiddenException({ code: 'self_review_forbidden', message: 'Ces heures doivent être contrôlées par quelqu\'un d\'autre.' }),
  resourceNotFound: () => new NotFoundException({ code: 'not_found', message: 'Élément introuvable.' }),
  conflict: (code: string, message: string) => new ConflictException({ code, message }),
  invalidField: (field: string, rule: string) => new BadRequestException({ code: 'validation_error', message: 'Données invalides.', fields: [{ field, rules: [rule] }] }),
  emailUnavailable: () => new ConflictException({ code: 'email_unavailable', message: 'Adresse indisponible.' }),
};
