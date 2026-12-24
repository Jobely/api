/** Identité vérifiée (jeton signé), jamais un paramètre fourni par le client. */
export interface RequestContext {
  userId: string;
  companyId: string;
  membershipId: string;
  sessionId: string;
}
