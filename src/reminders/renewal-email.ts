import { emailLayout, emailParagraph, emailSteps } from '../email/email-layout';

export interface RenewalReminder {
  firstName: string | null; companyName: string; planName: string;
  endsAt: Date; graceEndsAt: Date; timezone: string; daysLeft: number;
}

const STEPS = [
  'Ouvrez l\'application Jobely sur votre téléphone.',
  'Touchez « Renouveler » sur l\'écran d\'accueil.',
  'Confirmez le paiement sur la page sécurisée.',
];

/**
 * Rappel d'échéance. Ni montant (il s'affiche dans l'application, au prix du jour), ni lien : une messagerie
 * n'ouvre pas l'application, et un e-mail de paiement sans lien ne peut pas servir de modèle à un hameçonnage.
 */
export function renewalEmail(r: RenewalReminder) {
  const date = (d: Date) => new Intl.DateTimeFormat('fr-FR', { dateStyle: 'long', timeZone: r.timezone }).format(d);
  const company = r.companyName.replace(/\s+/g, ' ');
  const when = r.daysLeft <= 0 ? 'aujourd\'hui' : r.daysLeft === 1 ? 'demain' : `dans ${r.daysLeft} jours`;
  const greeting = r.firstName ? `Bonjour ${r.firstName},` : 'Bonjour,';
  const main = `La période payée pour ${company} se termine le ${date(r.endsAt)}. Renouvelez-la pour que votre équipe continue sans interruption. La nouvelle période commence à la fin de celle-ci : vous ne perdez aucun jour.`;
  const after = r.graceEndsAt > r.endsAt
    ? `Sans renouvellement, l'accès reste ouvert jusqu'au ${date(r.graceEndsAt)}, puis il est bloqué. Vos données sont toujours conservées.`
    : 'Sans renouvellement, l\'accès est bloqué à cette date. Vos données sont toujours conservées.';
  const footer = `Vous recevez ce message car vous gérez l'abonnement pour ${company}. Jobely ne vous demandera jamais votre code de paiement par e-mail.`;
  return {
    subject: `Votre formule ${r.planName} se termine ${when}`,
    html: emailLayout({
      title: 'Échéance de votre abonnement Jobely', preheader: `Renouvelez depuis l'application avant le ${date(r.endsAt)}.`,
      greeting, heading: `Votre formule ${r.planName} se termine ${when}`,
      body: `${emailParagraph(main)}\n${emailSteps(STEPS)}\n${emailParagraph(after)}`, footer,
    }),
    text: `${greeting}\n\nVotre formule ${r.planName} se termine ${when}.\n\n${main}\n\n${STEPS.map((s, i) => `${i + 1}. ${s}`).join('\n')}\n\n${after}\n\n${footer}`,
  };
}
