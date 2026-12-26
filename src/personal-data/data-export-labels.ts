import type { DocumentLang } from '../payroll/dto/payout.dto';
import type { CorrectableField } from './dto/data-request.dto';

/** Textes de l'export ; les libellés de paie viennent de src/payroll/pay-labels.ts. Un code inconnu est écrit tel quel. */
interface Labels {
  title: string; file: string; generated: (date: string) => string; separator: string;
  account: { title: string; email: string; confirmed: string; toConfirm: string; since: string; policy: string; terms: string };
  person: { title: string; leftOn: string; department: string; groups: string; roles: string; fields: Record<CorrectableField, string> };
  hours: { title: string; columns: string[]; none: string; pause: (min: number) => string; cancelled: string; status: Record<string, string> };
  leave: { title: string; columns: string[]; none: string; days: (n: string) => string; status: Record<string, string>; balances: string; movements: string; movementColumns: string[]; types: Record<string, string> };
  pay: { title: string; none: string };
  requests: { title: string; none: string; columns: string[]; free: string; erase: string; status: Record<string, string> };
  security: { devices: string; deviceColumns: string[]; logins: string; loginColumns: string[]; none: string; unknown: string; kinds: Record<string, string> };
  assistant: { title: string; columns: string[]; me: string };
  more: { title: string; text: string };
  footer: string; page: string; of: string;
}

export const EXPORT_LABELS: Record<DocumentLang, Labels> = {
  fr: {
    title: 'Mes données personnelles', file: 'mes-donnees', generated: (d) => `Export du ${d}`, separator: '\u00a0: ',
    account: { title: 'Compte', email: 'Adresse e-mail', confirmed: 'confirmée', toConfirm: 'à confirmer', since: 'Compte créé le', policy: 'Politique de confidentialité lue', terms: 'Conditions d\'utilisation acceptées' },
    person: { title: 'Fiche', leftOn: 'Date de départ', department: 'Département', groups: 'Groupes', roles: 'Responsabilités', fields: {
      firstName: 'Prénom', lastName: 'Nom', jobTitle: 'Poste', workEmail: 'E-mail professionnel', workPhone: 'Téléphone professionnel', employeeNumber: 'Matricule', hiredOn: 'Date d\'arrivée' } },
    hours: { title: 'Heures déclarées', columns: ['Date', 'Horaires', 'Activités et commentaire', 'État', 'Durée'], none: 'Aucune heure déclarée.', pause: (m) => `pause ${m} min`, cancelled: 'Annulée',
      status: { submitted: 'À contrôler', confirmed: 'Confirmée', disputed: 'Contestée', correction_requested: 'À corriger', corrected: 'Corrigée', closed: 'Clôturée' } },
    leave: { title: 'Absences', columns: ['Dates', 'Type et commentaire', 'État', 'Durée'], none: 'Aucune absence.', days: (n) => `${n} j`,
      status: { pending: 'En attente', approved: 'Accordée', rejected: 'Refusée', canceled: 'Annulée', withdrawn: 'Retirée' }, balances: 'Soldes de congés', movements: 'Mouvements des soldes',
      movementColumns: ['Date', 'Type d\'absence', 'Mouvement', 'Jours'], types: { accrual: 'Crédit mensuel', taken: 'Congé pris', adjustment: 'Correction', reversal: 'Jours rendus', carry_over: 'Report', expiry: 'Jours perdus', departure: 'Départ' } },
    pay: { title: 'Paies validées', none: 'Aucune paie validée.' },
    requests: { title: 'Demandes de rectification', none: 'Aucune demande.', columns: ['Date', 'Demande', 'Réponse', 'État'], free: 'Autre', erase: 'à effacer',
      status: { received: 'En attente', in_progress: 'En cours', fulfilled: 'Acceptée', rejected: 'Refusée', withdrawn: 'Retirée' } },
    security: { devices: 'Appareils connectés', deviceColumns: ['Appareil', 'Adresse IP', 'Dernière activité'], logins: 'Connexions des 12 derniers mois', loginColumns: ['Date', 'Événement', 'Appareil', 'Adresse IP'],
      none: 'Aucune connexion enregistrée.', unknown: 'Appareil inconnu', kinds: { login: 'Connexion', password_failed: 'Mot de passe incorrect', code_failed: 'Code incorrect' } },
    assistant: { title: 'Échanges avec Jobe', columns: ['Date', 'Auteur', 'Message'], me: 'Moi' },
    more: { title: 'Ce qui n\'est pas dans ce document', text: 'Les échanges sur chaque déclaration d\'heures ou d\'absence se lisent dans l\'application. Une paie en préparation n\'y figure pas. Votre mot de passe et vos codes de sécurité ne sont jamais exportés. Pour toute autre donnée, adressez-vous à votre entreprise.' },
    footer: 'Document personnel et confidentiel, produit à votre demande. Jobely n\'en garde aucune copie.', page: 'Page', of: 'sur',
  },
  en: {
    title: 'My personal data', file: 'my-data', generated: (d) => `Exported on ${d}`, separator: ': ',
    account: { title: 'Account', email: 'E-mail address', confirmed: 'confirmed', toConfirm: 'to be confirmed', since: 'Account created on', policy: 'Privacy policy read', terms: 'Terms of use accepted' },
    person: { title: 'Employee file', leftOn: 'Departure date', department: 'Department', groups: 'Groups', roles: 'Responsibilities', fields: {
      firstName: 'First name', lastName: 'Last name', jobTitle: 'Position', workEmail: 'Work e-mail', workPhone: 'Work phone', employeeNumber: 'Employee number', hiredOn: 'Start date' } },
    hours: { title: 'Hours logged', columns: ['Date', 'Times', 'Activities and comment', 'Status', 'Duration'], none: 'No hours logged.', pause: (m) => `${m} min break`, cancelled: 'Cancelled',
      status: { submitted: 'To review', confirmed: 'Confirmed', disputed: 'Disputed', correction_requested: 'To correct', corrected: 'Corrected', closed: 'Closed' } },
    leave: { title: 'Absences', columns: ['Dates', 'Type and comment', 'Status', 'Length'], none: 'No absence.', days: (n) => `${n} d`,
      status: { pending: 'Pending', approved: 'Approved', rejected: 'Declined', canceled: 'Cancelled', withdrawn: 'Withdrawn' }, balances: 'Leave balances', movements: 'Balance movements',
      movementColumns: ['Date', 'Absence type', 'Movement', 'Days'], types: { accrual: 'Monthly credit', taken: 'Leave taken', adjustment: 'Correction', reversal: 'Days returned', carry_over: 'Carry-over', expiry: 'Days lost', departure: 'Departure' } },
    pay: { title: 'Approved pay', none: 'No approved pay.' },
    requests: { title: 'Correction requests', none: 'No request.', columns: ['Date', 'Request', 'Answer', 'Status'], free: 'Other', erase: 'to be erased',
      status: { received: 'Pending', in_progress: 'In progress', fulfilled: 'Accepted', rejected: 'Declined', withdrawn: 'Withdrawn' } },
    security: { devices: 'Connected devices', deviceColumns: ['Device', 'IP address', 'Last activity'], logins: 'Sign-ins over the last 12 months', loginColumns: ['Date', 'Event', 'Device', 'IP address'],
      none: 'No sign-in recorded.', unknown: 'Unknown device', kinds: { login: 'Sign-in', password_failed: 'Wrong password', code_failed: 'Wrong code' } },
    assistant: { title: 'Exchanges with Jobe', columns: ['Date', 'Author', 'Message'], me: 'Me' },
    more: { title: 'What this document does not contain', text: 'The exchanges about each hours or absence entry can be read in the app. Pay still being prepared is not included. Your password and security codes are never exported. For any other data, contact your company.' },
    footer: 'Personal and confidential document, produced at your request. Jobely keeps no copy.', page: 'Page', of: 'of',
  },
};
