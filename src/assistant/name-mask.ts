export interface KnownPerson { id: string; firstName: string; lastName: string; /** L'utilisateur voit cette personne. */ visible: boolean }

/** Prénoms qui sont aussi des mots courants : masqués seulement avec une majuscule, sinon « les heures de mars » devient illisible. */
const COMMON_WORDS = new Set(('janvier fevrier mars avril mai juin juillet aout septembre octobre novembre decembre lundi mardi mercredi jeudi vendredi samedi dimanche '
  + 'rose pierre claire marche prudence juste parfait victoire espoir constant grace fortune desire aime noel ange fleur ami bien bon petit grand blanc noir '
  + 'may june april august hope faith joy will mark grant bill rich young long brown white black green king').split(' '));
const PARTICLES = new Set(['des', 'les', 'del', 'von', 'van', 'der', 'den', 'ben', 'dos', 'the', 'and']);

const EMAIL = /[^\s@<>()[\]]+@[^\s@<>()[\]]+\.[\p{L}]{2,}/gu;
/** Numéro international, ou au moins quatre paires de chiffres. Une date n'en est pas un. */
const PHONE = /(?<![\d])(?:(?:\+|00)\d[\d .-]{6,}\d|(?!\d{4}-\d{2}-\d{2}(?!\d))(?!\d{2}[.-]\d{2}[.-]\d{4}(?!\d))\d{2}(?:[ .-]?\d{2}){3,6})(?!\d)/g;

/** Minuscules sans accent, de même longueur que l'original : une position vaut dans les deux textes. */
const fold = (text: string) => Array.from({ length: text.length }, (_, i) => {
  const f = text[i].normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
  return f.length === 1 ? f : text[i];
}).join('');
const keyOf = (name: string) => fold(name.normalize('NFC')).split(/[\s\-'’]+/).filter(Boolean).join(' ');

/**
 * Remplace les noms, adresses et numéros par des codes avant l'envoi au fournisseur d'IA, et les remet dans la réponse.
 * [P1] : personne que l'utilisateur voit, rendue par son nom complet. [X1] : tout le reste, rendu exactement comme il a été écrit ;
 * le nom complet d'une personne hors du périmètre n'est donc jamais révélé.
 */
export class NameMask {
  private readonly codes = new Map<string, string>();
  private readonly names = new Map<string, string>();
  private readonly others = new Map<string, string>();
  private readonly byKey = new Map<string, Set<string>>(); // clé → codes ; vide : personne hors du périmètre
  private readonly pattern: RegExp | null;

  constructor(people: KnownPerson[]) {
    for (const p of people) {
      let code: string | null = null;
      if (p.visible) {
        code = `P${this.codes.size + 1}`;
        this.codes.set(p.id, code);
        this.names.set(code, `${p.firstName} ${p.lastName}`.trim());
      }
      const [first, last] = [keyOf(p.firstName), keyOf(p.lastName)];
      const parts = [first, last].flatMap((n) => n.split(' ')).filter((n) => n.length >= 3 && !PARTICLES.has(n));
      for (const key of [`${first} ${last}`, `${last} ${first}`, first, last, ...parts]) {
        if (key.trim().length < 2) continue;
        const known = this.byKey.get(key) ?? new Set<string>();
        if (code) known.add(code);
        this.byKey.set(key, known);
      }
    }
    const keys = [...this.byKey.keys()].sort((a, b) => b.length - a.length)
      .map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ /g, '[\\s\\-\'’]+'));
    this.pattern = keys.length ? new RegExp(`(?<![\\p{L}\\p{N}])(?:${keys.join('|')})(?![\\p{L}\\p{N}])`, 'gu') : null;
  }

  code(id: string): string {
    return `[${this.codes.get(id)}]`;
  }

  hide(input: string): string {
    const text = input.normalize('NFC').replace(EMAIL, (m) => this.other(m)).replace(PHONE, (m) => this.other(m));
    if (!this.pattern) return text;
    let out = '';
    let from = 0;
    for (const m of fold(text).matchAll(this.pattern)) {
      const written = text.slice(m.index, m.index + m[0].length);
      const key = keyOf(m[0]);
      if (COMMON_WORDS.has(key) && written[0] === written[0].toLowerCase()) continue;
      const codes = [...this.byKey.get(key) ?? []];
      out += text.slice(from, m.index) + (codes.length ? codes.map((c) => `[${c}]`).join(' / ') : this.other(written));
      from = m.index + m[0].length;
    }
    return out + text.slice(from);
  }

  /** `someone` remplace un code inventé par le modèle. */
  reveal(answer: string, someone: string): string {
    return answer
      .replace(/\[([PX]\d+(?:\s*[,/]\s*[PX]\d+)+)\]/g, (_, list: string) => list.replace(/[PX]\d+/g, '[$&]'))
      .replace(/\[([PX]\d+)\]|(?<![\p{L}\p{N}])([PX]\d+)(?![\p{L}\p{N}])/gu, (whole, a?: string, b?: string) => {
        const code = (a ?? b)!;
        return this.names.get(code) ?? this.others.get(code) ?? (a ? someone : whole);
      });
  }

  private other(written: string): string {
    for (const [code, text] of this.others) if (text === written) return `[${code}]`;
    const code = `X${this.others.size + 1}`;
    this.others.set(code, written);
    return `[${code}]`;
  }
}
