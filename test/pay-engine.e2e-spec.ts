import {
  addDays, CompensationSource, computeLines, computePay, ContributionRule, contributionsOf, divideRound, FrozenPay, gapOf, monthEnd, PayBasis, PayInput, PersonSources,
} from '../src/payroll/pay-engine';
import { displayMoney } from '../src/payroll/pay-labels';

/** Novembre 2026 : commence un dimanche, 21 jours travaillés du lundi au vendredi. */
const MONTH = '2026-11';
const calendar = (month: string): Record<string, number> => {
  const out: Record<string, number> = {};
  for (let d = `${month}-01`; d <= monthEnd(month); d = addDays(d, 1)) {
    const weekday = new Date(`${d}T00:00:00Z`).getUTCDay();
    if (weekday !== 0 && weekday !== 6) out[d] = 1;
  }
  return out;
};
const basis = (b: Partial<PayBasis> = {}, month = MONTH): PayBasis => ({ calendar: calendar(month), weeklyMinutes: 2400, overtimePercent: null, ...b });
const comp = (type: CompensationSource['type'], amount: number, c: Partial<CompensationSource> = {}): CompensationSource => ({
  id: 'a', type, label: null, startsOn: '2026-01-01', endedOn: null, versions: [{ no: 1, from: '2026-01-01', amount }], ...c,
});
const person = (compensations: CompensationSource[], p: Partial<PersonSources> = {}): PersonSources => ({
  hiredOn: null, leftOn: null, minutes: {}, unpaid: [], compensations, ...p,
});
const inputs = (i: Record<string, PayInput> = {}) => new Map(Object.entries(i));
const none = () => 0;
const pay = (p: PersonSources, i: Record<string, PayInput> = {}, b = basis()) => computePay(MONTH, p, b, inputs(i), none, []);
const codes = (r: { alerts: { code: string }[] }) => r.alerts.map((a) => a.code);

describe('Moteur de paie', () => {
  it('arrondit au plus proche, sans perte sur les grands montants', () => {
    expect([divideRound(5n, 2n), divideRound(-5n, 2n), divideRound(7n, 3n), divideRound(0n, 9n)]).toEqual([3, -3, 2, 0]);
    expect(divideRound(9_999_999_999_999n * 42n, 42n)).toBe(9_999_999_999_999);
  });

  describe('salaire mensuel', () => {
    it('mois complet : le montant exact, sans compter les heures', () => {
      const r = pay(person([comp('monthly_salary', 150_000)], { minutes: { '2026-11-02': 60 } }));
      expect(r).toMatchObject({ total: 150_000, alerts: [] });
      expect(r.lines[0]).not.toHaveProperty('days');
    });

    it('arrivée, départ ou arrêt : au prorata des jours travaillés', () => {
      // À partir du 16 : 11 jours sur 21.
      expect(pay(person([comp('monthly_salary', 210_000)], { hiredOn: '2026-11-16' })).lines[0]).toMatchObject({ amount: 110_000, days: 11, ofDays: 21 });
      expect(pay(person([comp('monthly_salary', 210_000)], { leftOn: '2026-11-13' })).total).toBe(100_000);
      expect(pay(person([comp('monthly_salary', 210_000, { endedOn: '2026-11-13' })])).total).toBe(100_000);
      // Le 1er est un dimanche : arrivé le lundi 2, le mois est complet.
      expect(pay(person([comp('monthly_salary', 210_000)], { hiredOn: '2026-11-02' })).lines[0]).toMatchObject({ amount: 210_000 });
      expect(pay(person([comp('monthly_salary', 210_000)], { leftOn: '2026-10-31' })).lines).toEqual([]);
    });

    it('augmentation en cours de mois : chaque jour à son montant ; à date égale, la dernière saisie compte', () => {
      const versions = [{ no: 1, from: '2026-01-01', amount: 210_000 }, { no: 2, from: '2026-11-16', amount: 999 }, { no: 3, from: '2026-11-16', amount: 420_000 }];
      expect(pay(person([comp('monthly_salary', 0, { versions })])).total).toBe(100_000 + 220_000);
    });

    it('absence non payée : salaire ÷ jours travaillés × jours d\'absence, demi-journées comprises', () => {
      const unpaid = [{ start: '2026-11-05', end: '2026-11-09', startHalf: true, endHalf: false }]; // jeudi après-midi, vendredi, lundi
      const r = pay(person([comp('monthly_salary', 210_000)], { unpaid }));
      expect(r.lines[1]).toMatchObject({ key: 'absence-a', kind: 'unpaid_absence', days: 2.5, ofDays: 21, amount: -25_000 });
      expect(r.total).toBe(185_000);
      expect(pay(person([comp('monthly_salary', 210_000)], { unpaid }), { 'absence-a': { amount: 10_000 } }).total).toBe(200_000);
      // Tout le mois : jamais en dessous de zéro.
      expect(pay(person([comp('monthly_salary', 210_000)], { unpaid: [{ start: '2026-10-01', end: '2026-12-31', startHalf: false, endHalf: false }] })))
        .toMatchObject({ total: 0, alerts: [] });
    });

    it('un jour férié à moitié travaillé compte pour moitié', () => {
      const b = basis({ calendar: { ...calendar(MONTH), '2026-11-13': 0.5 } }); // 20,5 jours
      expect(pay(person([comp('monthly_salary', 205_000)], { hiredOn: '2026-11-13' }), {}, b).lines[0]).toMatchObject({ days: 11.5, ofDays: 20.5, amount: 115_000 });
    });
  });

  describe('à l\'heure', () => {
    const minutes = { '2026-10-31': 600, '2026-11-02': 480, '2026-11-03': 450 };

    it('seulement les heures validées du mois, chacune à son taux', () => {
      const versions = [{ no: 1, from: '2026-01-01', amount: 1000 }, { no: 2, from: '2026-11-03', amount: 1200 }];
      expect(pay(person([comp('hourly', 0, { versions })], { minutes })).lines[0]).toMatchObject({ minutes: 930, amount: 8000 + 9000 });
      expect(codes(pay(person([comp('hourly', 1000)])))).toEqual(['no_hours']);
    });

    it('deux taux le même jour : rien n\'est deviné, il faut répartir les heures', () => {
      const p = person([comp('hourly', 1000), comp('hourly', 2000, { id: 'b' })], { minutes });
      const r = pay(p);
      expect(codes(r)).toEqual(['several_hourly', 'quantity_missing']);
      expect(r.lines.map((l) => l.amount)).toEqual([null, null]);
      expect(pay(p, { 'comp-a': { minutes: 480 }, 'comp-b': { minutes: 450 } })).toMatchObject({ total: 8000 + 15_000 });
    });

    it('deux taux qui se suivent dans le mois se calculent seuls', () => {
      const p = person([comp('hourly', 1000, { endedOn: '2026-11-02' }), comp('hourly', 2000, { id: 'b', startsOn: '2026-11-03', versions: [{ no: 1, from: '2026-11-03', amount: 2000 }] })], { minutes });
      expect(pay(p)).toMatchObject({ total: 8000 + 15_000, alerts: [] });
    });

    it('heures supplémentaires : signalées, puis majorées si l\'entreprise a fixé un taux', () => {
      const week = Object.fromEntries(['02', '03', '04', '05', '06'].map((d) => [`2026-11-${d}`, 540])); // 45 h
      const p = person([comp('hourly', 1000)], { minutes: week });
      expect(pay(p)).toMatchObject({ total: 45_000, alerts: [{ code: 'overtime', count: 300 }] });
      const paid = pay(p, {}, basis({ overtimePercent: 20 }));
      expect(paid.lines[1]).toMatchObject({ key: 'overtime-a', minutes: 300, percent: 20, amount: 1000 }); // 5 h × 1000 × 20 %
      expect(paid.alerts).toEqual([]);
      // Au mois, rien n'est calculé : seulement signalé.
      expect(pay(person([comp('monthly_salary', 1)], { minutes: week }), {}, basis({ overtimePercent: 20 }))).toMatchObject({ total: 1, alerts: [{ code: 'overtime', count: 300 }] });
    });

    it('une semaine à cheval compte une seule fois : dans le mois où elle se termine, ou celui du départ', () => {
      const p = person([comp('hourly', 1000)], { minutes: Object.fromEntries(['11-30', '12-01', '12-02', '12-03', '12-04'].map((d) => [`2026-${d}`, 540])) });
      const alerts = (month: string, q = p) => computePay(month, q, basis({}, month), inputs(), none, []).alerts;
      expect(alerts('2026-11')).toEqual([]);
      expect(alerts('2026-12')).toEqual([{ code: 'overtime', count: 300 }]);
      const left = { ...p, minutes: { '2026-11-30': 2700 }, leftOn: '2026-11-30' };
      expect(alerts('2026-11', left)).toEqual([{ code: 'overtime', count: 300 }]);
      expect(alerts('2026-12', left)).toEqual([]);
    });
  });

  it('à la journée ou à la mission : la quantité est à saisir, zéro compris', () => {
    const p = person([comp('daily', 7500), comp('per_mission', 20_000, { id: 'b' })]);
    expect(codes(pay(p))).toEqual(['quantity_missing']);
    expect(pay(p, { 'comp-a': { quantity: 1250 }, 'comp-b': { quantity: 0 } })).toMatchObject({ total: 93_750, alerts: [] });
  });

  it('forfait : versé quand l\'entreprise le décide, dépassement signalé, masqué une fois soldé', () => {
    const p = person([comp('fixed_contract', 300_000)]);
    const run = (paid: number, i: Record<string, PayInput> = {}) => computePay(MONTH, p, basis(), inputs(i), () => paid, []);
    expect(run(100_000).lines[0]).toMatchObject({ amount: 0, agreed: 300_000, alreadyPaid: 100_000 });
    expect(run(100_000, { 'comp-a': { amount: 200_000 } })).toMatchObject({ total: 200_000, alerts: [] });
    expect(codes(run(100_000, { 'comp-a': { amount: 200_001 } }))).toEqual(['fixed_exceeded']);
    expect(run(300_000).lines).toEqual([]);
  });

  it('bénévole : rien, mais des frais peuvent être remboursés', () => {
    const p = person([comp('volunteer', 0)]);
    expect(pay(p)).toEqual({ lines: [], total: 0, alerts: [] });
    expect(pay(p, { 'extra-1': { kind: 'reimbursement', label: 'Transport', amount: 5000 } }).total).toBe(5000);
  });

  it('primes, avances et retenues ; un total négatif est refusé', () => {
    const p = person([comp('stipend', 50_000)]);
    const extras = { 'extra-1': { kind: 'bonus', label: 'Fête', amount: 10_000 }, 'extra-2': { kind: 'advance', label: 'Avance', amount: 20_000 } } satisfies Record<string, PayInput>;
    expect(pay(p, extras)).toMatchObject({ total: 40_000, alerts: [] });
    expect(pay(p, { ...extras, 'extra-3': { kind: 'deduction', label: 'Casse', amount: 40_001 } })).toMatchObject({ total: -1, alerts: [{ code: 'negative_total' }] });
  });

  describe('écart d\'un mois validé', () => {
    const p = person([comp('hourly', 1000)], { minutes: { '2026-11-02': 480 } });
    const freeze = (month: string, q: PersonSources, i: Record<string, PayInput> = {}, gaps: { month: string; amount: number; employee: number; employer: number }[] = []): FrozenPay =>
      ({ month, basis: basis({}, month), lines: computePay(month, q, basis({}, month), inputs(i), none, gaps).lines });
    const more = { ...p, minutes: { ...p.minutes, '2026-11-03': 60 } };

    it('heures ajoutées après coup : proposées une seule fois', () => {
      const november = freeze(MONTH, p);
      expect(gapOf(november, p, inputs(), [], none).amount).toBe(0);
      expect(gapOf(november, more, inputs(), [], none).amount).toBe(1000);
      const december = freeze('2026-12', more, {}, [{ month: MONTH, amount: 1000, employee: 0, employer: 0 }]);
      expect(december.lines.at(-1)).toMatchObject({ key: 'adjust-2026-11', kind: 'adjustment', amount: 1000, covers: 1000 });
      expect(gapOf(november, more, inputs(), [december], none).amount).toBe(0);
      expect(gapOf(december, more, inputs(), [november], none).amount).toBe(0); // la régularisation n'en crée pas d'autre
    });

    it('écart écarté par l\'entreprise : il ne revient pas', () => {
      const november = freeze(MONTH, p);
      const december = freeze('2026-12', more, { 'adjust-2026-11': { amount: 0, reason: 'Déjà réglé' } }, [{ month: MONTH, amount: 1000, employee: 0, employer: 0 }]);
      expect(december.lines.at(-1)).toMatchObject({ amount: 0, proposed: 1000, overridden: true });
      expect(gapOf(november, more, inputs(), [december], none).amount).toBe(0);
    });

    it('changer un réglage plus tard ne crée pas de faux écart', () => {
      const salaried = person([comp('monthly_salary', 210_000)], { hiredOn: '2026-11-16' });
      expect(gapOf(freeze(MONTH, salaried), salaried, inputs(), [], none).amount).toBe(0);
      const raised = person([comp('monthly_salary', 0, { versions: [{ no: 1, from: '2026-01-01', amount: 210_000 }, { no: 2, from: '2026-11-16', amount: 231_000 }] })], { hiredOn: '2026-11-16' });
      expect(gapOf(freeze(MONTH, salaried), raised, inputs(), [], none).amount).toBe(11_000);
      expect(gapOf(freeze(MONTH, salaried, { 'comp-a': { amount: 100_000 } }), raised, inputs({ 'comp-a': { amount: 100_000 } }), [], none).amount).toBe(0); // montant décidé à la main
    });
  });

  describe('cotisations', () => {
    const rule = (r: Partial<ContributionRule> = {}): ContributionRule => ({
      id: 'k', name: 'Retraite', mode: 'percent', employee: 4_000, employer: 17_500, types: ['monthly_salary', 'hourly'], bonuses: false, ceiling: null, ...r });
    const withRules = (...contributions: ContributionRule[]) => basis({ contributions });
    const salaried = person([comp('monthly_salary', 150_000)]);

    it('pourcentage : la part du collaborateur se retire, celle de l\'entreprise est à part', () => {
      const r = pay(salaried, {}, withRules(rule()));
      expect(r.lines.slice(1)).toEqual([
        { key: 'contrib-k', kind: 'contribution', label: 'Retraite', percent: 4, base: 150_000, amount: -6_000, proposed: -6_000, overridden: false },
        { key: 'employer-k', kind: 'employer_contribution', label: 'Retraite', percent: 17.5, base: 150_000, amount: 26_250, proposed: 26_250, overridden: false },
      ]);
      expect(r.total).toBe(144_000);
      expect(contributionsOf(r.lines)).toEqual({ employee: 6_000, employer: 26_250 });
    });

    it('valeur fixe : due en entier, une seule part possible', () => {
      const r = pay(person([comp('monthly_salary', 210_000)], { hiredOn: '2026-11-16' }), {}, withRules(rule({ mode: 'fixed', employee: 1_500, employer: null })));
      expect(r.lines.at(-1)).toEqual({ key: 'contrib-k', kind: 'contribution', label: 'Retraite', amount: -1_500, proposed: -1_500, overridden: false });
      expect(r.total).toBe(108_500);
    });

    it('base : types choisis, absences et montants décidés ; jamais frais, avances ni retenues', () => {
      const extras: Record<string, PayInput> = {
        'extra-1': { kind: 'bonus', label: 'a', amount: 10_000 }, 'extra-2': { kind: 'reimbursement', label: 'b', amount: 5_000 },
        'extra-3': { kind: 'advance', label: 'c', amount: 20_000 }, 'extra-4': { kind: 'deduction', label: 'd', amount: 1_000 } };
      const p = person([comp('monthly_salary', 210_000), comp('per_mission', 7_000, { id: 'm' })],
        { unpaid: [{ start: '2026-11-05', end: '2026-11-05', startHalf: false, endHalf: false }] });
      const base = (i: Record<string, PayInput>, r: Partial<ContributionRule> = {}) =>
        pay(p, { ...extras, 'comp-m': { quantity: 200 }, ...i }, withRules(rule(r))).lines.find((l) => l.kind === 'contribution')?.base;
      expect(base({})).toBe(200_000);
      expect(base({}, { bonuses: true })).toBe(210_000);
      expect(base({}, { types: ['per_mission'] })).toBe(14_000);
      expect(base({ 'absence-a': { amount: 0 } })).toBe(210_000);
      expect(base({}, { ceiling: 90_000 })).toBe(90_000);
      expect(base({}, { types: ['stipend'], bonuses: true })).toBeUndefined(); // une prime seule ne crée pas de cotisation
    });

    it('rien à payer, rien à cotiser ; un montant remplacé garde le calcul proposé', () => {
      expect(pay(person([comp('hourly', 1_000)]), {}, withRules(rule(), rule({ id: 'f', mode: 'fixed' }))).lines).toHaveLength(1);
      const r = pay(salaried, { 'contrib-k': { amount: 5_000, reason: 'Accord' }, 'employer-k': { amount: 0 } }, withRules(rule()));
      expect(r.lines.slice(1)).toMatchObject([{ amount: -5_000, proposed: -6_000, overridden: true, reason: 'Accord' }, { amount: 0, proposed: 26_250, overridden: true }]);
      expect(r.total).toBe(145_000);
    });

    it('écart d\'un mois validé : net et cotisations aux taux d\'alors, réglés une seule fois', () => {
      const old = withRules(rule());
      const november: FrozenPay = { month: MONTH, basis: old, lines: pay(salaried, {}, old).lines };
      const absent = { ...salaried, unpaid: [{ start: '2026-11-05', end: '2026-11-05', startHalf: false, endHalf: false }] };
      const gap = gapOf(november, absent, inputs(), [], none); // 150 000 ÷ 21 = 7 143 de moins
      expect(gap).toEqual({ amount: -7_143 + 286, employee: -286, employer: -1_250 });
      const later = basis({ contributions: [rule({ employee: 9_000 })] }, '2026-12');
      const december = computePay('2026-12', absent, later, inputs(), none, [{ month: MONTH, ...gap }]);
      expect(december.lines.at(-1)).toMatchObject({ kind: 'adjustment', amount: -6_857, employee: -286, employer: -1_250 });
      expect(december.lines.find((l) => l.kind === 'contribution')).toMatchObject({ base: 150_000 }); // la régularisation n'y entre pas
      expect(gapOf(november, absent, inputs(), [{ month: '2026-12', basis: later, lines: december.lines }], none)).toEqual({ amount: 0, employee: 0, employer: 0 });
      // Paie validée avant l'existence des cotisations : aucun écart inventé.
      expect(gapOf({ month: MONTH, basis: basis(), lines: pay(salaried).lines }, salaried, inputs(), [], none)).toEqual({ amount: 0, employee: 0, employer: 0 });
    });
  });

  it('une saisie sur une ligne disparue est ignorée', () => {
    expect(computeLines(MONTH, person([]), basis(), inputs({ 'comp-z': { amount: 5 } })).lines).toEqual([]);
  });
});

describe('Montants des documents', () => {
  const show = (...args: Parameters<typeof displayMoney>) => displayMoney(...args).replace(/\s/g, ' ');

  it('francs, dirham et dinars : la devise suit toujours le montant', () => {
    expect(show('150000', 'XOF', 'fr')).toBe('150 000 F CFA');
    expect(show('150000', 'XOF', 'en')).toBe('150,000 F CFA');
    expect(show('-6750', 'XOF', 'en')).toBe('-6,750 F CFA');
    expect(show('12.50', 'MAD', 'en')).toBe('12.50 MAD');
  });

  it('euro et dollar : la langue décide', () => {
    expect(show('15.00', 'EUR', 'fr')).toBe('15,00 €');
    expect(show('15.00', 'EUR', 'en')).toBe('€15.00');
    expect(show('-15.00', 'EUR', 'en')).toBe('-€15.00');
  });
});
