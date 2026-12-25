import type { DocumentLang } from './dto/payout.dto';
import type { CompensationType } from './dto/compensation.dto';
import type { LineKind } from './pay-engine';
import type { PayoutMethod } from './payouts';

/** Textes des documents produits par l'API (PDF et CSV). Les écrans ont leurs propres traductions. */
interface Labels {
  kinds: Record<LineKind, string>;
  types: Record<CompensationType, string>;
  methods: Record<PayoutMethod, string>;
  recap: { title: string; employee: string; job: string; number: string; validatedOn: string; line: string; detail: string; amount: string; total: string; payouts: string; none: string; paid: string; remaining: string; note: string; page: string; of: string; adjustment: string };
  /** Détail d'une ligne : nombre d'heures, de jours, de missions, prorata. */
  hours: (h: string) => string; days: (n: string) => string; missions: (n: string) => string; share: (d: string, of: string) => string;
  csv: { pays: string[]; payouts: string[]; files: { pays: string; payouts: string; recap: string } };
}

export const LABELS: Record<DocumentLang, Labels> = {
  fr: {
    kinds: { compensation: 'Rémunération', unpaid_absence: 'Absence non payée', overtime: 'Heures supplémentaires', adjustment: 'Régularisation', contribution: 'Cotisation',
      employer_contribution: 'Cotisation de l\'entreprise', bonus: 'Prime', reimbursement: 'Remboursement de frais', advance: 'Avance déjà versée', deduction: 'Retenue' },
    types: { monthly_salary: 'Salaire mensuel', hourly: 'À l\'heure', daily: 'À la journée', per_mission: 'À la mission', fixed_contract: 'Forfait', stipend: 'Indemnité', volunteer: 'Bénévole' },
    methods: { cash: 'Espèces', bank_transfer: 'Virement', mobile_money: 'Mobile money', cheque: 'Chèque', other: 'Autre' },
    recap: { title: 'Récapitulatif de paie', employee: 'Personne', job: 'Fonction', number: 'Matricule', validatedOn: 'Paie validée le', line: 'Élément', detail: 'Détail', amount: 'Montant', total: 'Total à payer',
      payouts: 'Versements', none: 'Aucun versement noté à ce jour.', paid: 'Versé', remaining: 'Reste à verser', page: 'Page', of: 'sur', adjustment: 'Régularisation',
      note: 'Document informatif établi par l\'entreprise avec Jobely. Il ne remplace pas un bulletin de paie lorsque la loi en exige un.' },
    hours: (h) => `${h}`, days: (n) => `${n} jour(s)`, missions: (n) => `${n} mission(s)`, share: (d, of) => `${d} sur ${of} jours travaillés`,
    csv: { pays: ['Mois', 'Matricule', 'Nom', 'Prénom', 'Catégorie', 'Libellé', 'Base', 'Taux (%)', 'Montant', 'Part de l\'entreprise', 'Devise'],
      payouts: ['Mois', 'Matricule', 'Nom', 'Prénom', 'Date du versement', 'Moyen', 'Référence', 'Montant', 'Devise'], files: { pays: 'paie-detail', payouts: 'paie-versements', recap: 'recapitulatif-paie' } },
  },
  en: {
    kinds: { compensation: 'Pay', unpaid_absence: 'Unpaid absence', overtime: 'Overtime', adjustment: 'Adjustment', contribution: 'Contribution', employer_contribution: 'Company contribution',
      bonus: 'Bonus', reimbursement: 'Expense reimbursement', advance: 'Advance already paid', deduction: 'Deduction' },
    types: { monthly_salary: 'Monthly salary', hourly: 'Hourly', daily: 'Daily', per_mission: 'Per assignment', fixed_contract: 'Fixed price', stipend: 'Allowance', volunteer: 'Volunteer' },
    methods: { cash: 'Cash', bank_transfer: 'Bank transfer', mobile_money: 'Mobile money', cheque: 'Cheque', other: 'Other' },
    recap: { title: 'Pay summary', employee: 'Person', job: 'Position', number: 'Employee number', validatedOn: 'Pay approved on', line: 'Item', detail: 'Details', amount: 'Amount', total: 'Total to pay',
      payouts: 'Payments', none: 'No payment recorded to date.', paid: 'Paid', remaining: 'Still to pay', page: 'Page', of: 'of', adjustment: 'Adjustment',
      note: 'Informative document prepared by the company with Jobely. It does not replace a payslip where the law requires one.' },
    hours: (h) => `${h}`, days: (n) => `${n} day(s)`, missions: (n) => `${n} assignment(s)`, share: (d, of) => `${d} of ${of} working days`,
    csv: { pays: ['Month', 'Employee number', 'Last name', 'First name', 'Category', 'Label', 'Base', 'Rate (%)', 'Amount', 'Company share', 'Currency'],
      payouts: ['Month', 'Employee number', 'Last name', 'First name', 'Payment date', 'Method', 'Reference', 'Amount', 'Currency'], files: { pays: 'pay-details', payouts: 'pay-payments', recap: 'pay-summary' } },
  },
};

const LOCALES: Record<DocumentLang, string> = { fr: 'fr-FR', en: 'en-GB' };
/** Devises écrites après le montant dans toutes les langues, comme dans l'application mobile. */
const SYMBOL_ALWAYS_AFTER = new Set(['XOF', 'XAF', 'GNF', 'RWF', 'CDF', 'MAD', 'DZD', 'TND']);
/** Montant décimal exact (« -6750 », « 12.50 ») dans la langue du document. */
export function displayMoney(amount: string, currency: string, lang: DocumentLang): string {
  const digits = amount.split('.')[1]?.length ?? 0;
  const format = new Intl.NumberFormat(LOCALES[lang], { style: 'currency', currency, minimumFractionDigits: digits, maximumFractionDigits: digits });
  if (!SYMBOL_ALWAYS_AFTER.has(currency)) return format.format(Number(amount));
  const parts = format.formatToParts(Number(amount));
  const number = parts.filter((p) => p.type !== 'currency' && p.type !== 'literal').map((p) => p.value).join('');
  return `${number}\u00a0${parts.find((p) => p.type === 'currency')!.value}`;
}
export const displayNumber = (n: number, lang: DocumentLang) => new Intl.NumberFormat(LOCALES[lang], { maximumFractionDigits: 3 }).format(n);
/** « 2026-11-30 » → « 30 novembre 2026 » ; « 2026-11 » → « novembre 2026 ». */
export function displayDate(date: string, lang: DocumentLang): string {
  const full = date.length > 7;
  const text = new Intl.DateTimeFormat(LOCALES[lang], { timeZone: 'UTC', year: 'numeric', month: 'long', ...(full ? { day: 'numeric' } : {}) }).format(new Date(full ? date : `${date}-01`));
  return lang === 'fr' ? text.replace(/^1 /, '1er ') : text;
}
