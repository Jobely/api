import { sql } from 'kysely';

export type Lang = 'fr' | 'en';

/** Même règle que l'application : anglais si c'est la langue préférée du téléphone, sinon français. */
export const langOf = (acceptLanguage: string | undefined): Lang => (/^\s*en\b/i.test(acceptLanguage ?? '') ? 'en' : 'fr');

/**
 * Nom dans la langue du lecteur (app.current_lang, migration 045) s'il est encore celui fourni par Jobely ; tel quel si l'entreprise
 * l'a saisi ou modifié. À la lecture seulement : ne jamais enregistrer le résultat. `alias` : table portant `code` et `name`.
 */
export const shownName = (kind: 'leave' | 'work' | 'plan' | 'role', alias: string) =>
  sql<string>`app.shown_text(${`${kind}.`} || ${sql.ref(`${alias}.code`)}, ${sql.ref(`${alias}.name`)})`;
