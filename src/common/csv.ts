import type { Lang } from './lang';

export type Cell = string | { number: string } | null;

/**
 * CSV lisible par un tableur : séparateur et décimale de la langue, BOM pour les accents.
 * Un texte saisi ne peut pas devenir une formule (« =… ») à l'ouverture ; un nombre reste un nombre, même négatif.
 */
export function toCsv(rows: readonly (readonly Cell[])[], lang: Lang): string {
  const [separator, decimal] = lang === 'fr' ? [';', ','] : [',', '.'];
  const cell = (c: Cell): string => {
    if (c === null) return '';
    if (typeof c !== 'string') return c.number.replace('.', decimal);
    const text = c.replace(/[\u0000-\u001f\u007f]+/g, ' ');
    const safe = /^\s*[=+\-@]/.test(text) ? `'${text}` : text;
    return /[";,]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
  };
  return `\ufeff${rows.map((r) => r.map(cell).join(separator)).join('\r\n')}\r\n`;
}
