import { SetMetadata } from '@nestjs/common';

/** Rôles de l'équipe Jobely (platform.admin_account.role), du plus étendu au plus limité. */
export const ADMIN_ROLES = ['owner', 'manager', 'support', 'viewer'] as const;
export type AdminRole = (typeof ADMIN_ROLES)[number];

/**
 * Ce que chaque rôle permet. Lire les entreprises, le tableau de bord, le catalogue et les paiements est ouvert à tous les rôles.
 * `journal` : voir l'équipe et ses actions ; `team` : changer les rôles et les accès ; `self` : fermer sa propre session.
 */
const GRANTED = {
  self: ADMIN_ROLES,
  catalog: ['owner', 'manager'],
  payments: ['owner', 'manager'],
  support: ['owner', 'manager', 'support'],
  journal: ['owner', 'manager'],
  team: ['owner'],
} as const satisfies Record<string, readonly AdminRole[]>;
export type AdminRight = keyof typeof GRANTED;

export const allows = (role: AdminRole, right: AdminRight): boolean => (GRANTED[right] as readonly AdminRole[]).includes(role);
export const rightsOf = (role: AdminRole): AdminRight[] => (Object.keys(GRANTED) as AdminRight[]).filter((right) => right !== 'self' && allows(role, right));

export const ADMIN_RIGHT = 'admin-right';
/** Droit exigé par une route. Sans lui, AdminGuard laisse seulement lire : une écriture oubliée est refusée à tout le monde. */
export const NeedsRight = (right: AdminRight) => SetMetadata(ADMIN_RIGHT, right);
