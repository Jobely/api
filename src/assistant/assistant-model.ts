export interface ModelMessage { role: 'system' | 'user' | 'assistant'; content: string }
export interface ModelAnswer { text: string; inputTokens: number; outputTokens: number }

/** Quota gratuit du jour épuisé chez le fournisseur : inutile de réessayer avant le lendemain. */
export class ModelQuotaError extends Error {}

/** Fournisseur d'IA, remplaçable. Lève une erreur s'il n'a pas répondu ; ne journalise jamais le contenu échangé. */
export abstract class AssistantModel {
  abstract readonly configured: boolean;
  abstract ask(messages: ModelMessage[]): Promise<ModelAnswer>;
}
