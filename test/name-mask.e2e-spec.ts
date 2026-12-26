import { NameMask } from '../src/assistant/name-mask';

const people = [
  { id: 'a', firstName: 'Kossi', lastName: 'Mensah', visible: true },
  { id: 'b', firstName: 'Amélie Rose', lastName: 'd\'Almeida', visible: true },
  { id: 'c', firstName: 'Kossi', lastName: 'Adjo', visible: true },
  { id: 'd', firstName: 'Mars', lastName: 'Lawson', visible: true },
  { id: 'e', firstName: 'Yawa', lastName: 'Secrète', visible: false },
];

describe('Noms remplacés avant l\'envoi au fournisseur d\'IA', () => {
  let mask: NameMask;
  beforeEach(() => { mask = new NameMask(people); });

  it.each([
    ['Que penser de Kossi Mensah ?', 'Que penser de [P1] ?'],
    ['MENSAH kossi et l\'équipe', '[P1] et l\'équipe'],
    ['écris à amelie-rose d’almeida', 'écris à [P2]'],
    ['Almeida est là', '[P2] est là'],
    ['kossi est absent', '[P1] / [P3] est absent'], // deux personnes portent ce prénom
    ['Les heures de mars', 'Les heures de mars'],
    ['Et Mars ?', 'Et [P4] ?'],
    ['Mensahville n\'est pas un nom', 'Mensahville n\'est pas un nom'],
  ])('%s', (written, sent) => { expect(mask.hide(written)).toBe(sent); });

  it('adresses et numéros sont masqués, pas les dates ni les heures', () => {
    expect(mask.hide('kossi.mensah@demo.test ou +228 90 11 22 33, 90112233, 06.12.34.56.78')).toBe('[X1] ou [X2], [X3], [X4]');
    const kept = 'le 2026-12-26, le 26.12.2026, le 26/12/2026, 120 h 30, 1 500 000 F, de 08:00 à 17:00';
    expect(mask.hide(kept)).toBe(kept);
  });

  it('une personne hors du périmètre est masquée, et rendue exactement comme elle a été écrite', () => {
    expect(mask.hide('Et yawa ?')).toBe('Et [X1] ?');
    expect(mask.reveal('Je ne vois pas [X1].', 'un collaborateur')).toBe('Je ne vois pas yawa.');
  });

  it('la réponse retrouve les noms, même si le modèle déforme un peu les codes', () => {
    expect(mask.reveal('[P1], P2 et [P1, P3] ; [P99] ; P99 ; HP1', 'un collaborateur'))
      .toBe('Kossi Mensah, Amélie Rose d\'Almeida et Kossi Mensah, Kossi Adjo ; un collaborateur ; P99 ; HP1');
  });

  it('un nom contenant des caractères spéciaux ne casse rien ; aucune fiche non plus', () => {
    const odd = new NameMask([{ id: 'x', firstName: 'A.(b)', lastName: '$1', visible: true }]);
    expect(odd.reveal(odd.hide('A.(b) $1 !'), '')).toBe('A.(b) $1 !');
    expect(new NameMask([]).hide('Bonjour')).toBe('Bonjour');
  });
});
