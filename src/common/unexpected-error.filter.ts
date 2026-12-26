import { ArgumentsHost, Catch, HttpException, Logger } from '@nestjs/common';
import { BaseExceptionFilter } from '@nestjs/core';
import { DatabaseError } from 'pg';

/** Erreurs PostgreSQL dont le message nomme des objets de la base, jamais une valeur : structure, contraintes, connexion, verrous. */
const SAFE_SQLSTATE = /^(08|23|25|40|42|53|55|57)/;
/** Erreurs du langage dont le message ne cite aucune donnée. SyntaxError n'y est pas : JSON.parse recopie le texte lu. */
const SAFE_ERRORS = ['Error', 'TypeError', 'RangeError', 'ReferenceError'];

/**
 * Ce qu'on peut écrire d'une erreur imprévue : de quoi la retrouver dans le code, jamais une donnée. PostgreSQL recopie la ligne en
 * cause (« Key (email)=(…) », « invalid input syntax … ») : une adresse ou un salaire finirait dans le journal.
 */
export function describeError(e: unknown): string {
  if (!(e instanceof Error)) return 'valeur levée qui n\'est pas une erreur';
  const pg = e instanceof DatabaseError ? e : null;
  const facts = pg
    ? ['PostgreSQL', pg.code, pg.schema && pg.table && `${pg.schema}.${pg.table}`, pg.constraint]
    : [e.name, (e as NodeJS.ErrnoException).code];
  const safe = pg ? SAFE_SQLSTATE.test(pg.code ?? '') : SAFE_ERRORS.includes(e.name);
  // Les lignes d'appel seulement : la pile commence par le message, qui peut tenir sur plusieurs lignes.
  const calls = (e.stack ?? '').split('\n').filter((l) => /^\s+at /.test(l));
  return [[...facts, safe && e.message].filter(Boolean).join(' · '), ...calls].join('\n');
}

/** Réponse inchangée (celle de Nest, sans détail) ; seul le journal est filtré. */
@Catch()
export class UnexpectedErrorFilter extends BaseExceptionFilter {
  private readonly log = new Logger('Erreur imprévue');

  override catch(e: unknown, host: ArgumentsHost): void {
    if (e instanceof HttpException) return super.catch(e, host);
    // Corps trop gros, encodage inconnu… : la demande est en cause, pas le serveur.
    if (this.isHttpError(e) && e.statusCode < 500) return super.catch(new HttpException({ statusCode: e.statusCode, message: e.message }, e.statusCode), host);

    const req = host.switchToHttp().getRequest();
    // Le modèle de la route, pas l'adresse demandée : elle peut contenir une recherche.
    this.log.error(`${req.method} ${req.route?.path ?? '(route inconnue)'} · ${describeError(e)}`);
    super.catch(new HttpException({ statusCode: 500, message: 'Internal server error' }, 500), host);
  }
}
