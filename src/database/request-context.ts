import type { Lang } from '../common/lang';

/** Identité vérifiée (jeton signé), jamais un paramètre fourni par le client. */
export interface RequestContext {
  userId: string;
  companyId: string;
  membershipId: string;
  sessionId: string;
  /** Langue de l'application, demandée par le client. Français par défaut. */
  lang?: Lang;
}
