import { emailLayout, emailParagraph, emailSteps } from '../email/email-layout';

interface Common { firstName: string | null; companyName: string; endsAt: Date; timezone: string; daysLeft: number }
/** `daysLeft` : jours avant la fin de l'essai, l'échéance (`renewal`) ou le blocage (`grace`). */
export type Reminder =
  | (Common & { kind: 'trial' })
  | (Common & { kind: 'renewal' | 'grace'; planName: string; graceEndsAt: Date });

const OPEN = 'Ouvrez l\'application Jobely sur votre téléphone.';
const PAY = 'Confirmez le paiement sur la page sécurisée.';
const RENEW = [OPEN, 'Touchez « Renouveler » sur l\'écran d\'accueil.', PAY];
const SUBSCRIBE = [OPEN, 'Touchez « Abonnement et facturation », puis « Changer de formule ».', `Choisissez votre formule. ${PAY}`];
const KEPT = 'Vos données sont toujours conservées.';

/** Texte propre à chaque rappel ; l'habillage et les noms échappés sont communs. */
function content(r: Reminder, company: string, date: (d: Date) => string, when: string) {
  switch (r.kind) {
    case 'trial':
      return {
        subject: `Votre essai Jobely se termine ${when}`,
        preheader: 'Choisissez une formule depuis l\'application pour garder l\'accès.',
        main: `L'essai gratuit pour ${company} se termine le ${date(r.endsAt)}. Choisissez une formule pour que votre équipe continue sans interruption. Vos jours d'essai restants s'ajoutent à votre première période : vous ne perdez rien en vous abonnant maintenant.`,
        steps: SUBSCRIBE,
        after: `Sans abonnement, l'accès de votre équipe est bloqué à la fin de l'essai. ${KEPT} Vous pourrez vous abonner plus tard pour les retrouver.`,
      };
    case 'renewal':
      return {
        subject: `Votre formule ${r.planName} se termine ${when}`,
        preheader: `Renouvelez depuis l'application avant le ${date(r.endsAt)}.`,
        main: `La période payée pour ${company} se termine le ${date(r.endsAt)}. Renouvelez-la pour que votre équipe continue sans interruption. La nouvelle période commence à la fin de celle-ci : vous ne perdez aucun jour.`,
        steps: RENEW,
        after: r.graceEndsAt > r.endsAt
          ? `Sans renouvellement, l'accès reste ouvert jusqu'au ${date(r.graceEndsAt)}, puis il est bloqué. ${KEPT}`
          : `Sans renouvellement, l'accès est bloqué à cette date. ${KEPT}`,
      };
    case 'grace':
      return {
        subject: r.daysLeft > 1 ? `Votre formule ${r.planName} est à renouveler` : `Votre accès à Jobely sera bloqué ${when}`,
        preheader: `L'accès de votre équipe reste ouvert jusqu'au ${date(r.graceEndsAt)}.`,
        main: `La période payée pour ${company} s'est terminée le ${date(r.endsAt)}. L'accès de votre équipe reste ouvert jusqu'au ${date(r.graceEndsAt)}. La nouvelle période partira du ${date(r.endsAt)}.`,
        steps: RENEW,
        after: `Sans renouvellement, l'accès est ensuite bloqué pour toute l'équipe. ${KEPT} Si vous venez de payer, ignorez ce message.`,
      };
  }
}

/**
 * Rappels d'abonnement. Ni montant (il s'affiche dans l'application, au prix du jour), ni lien : une messagerie
 * n'ouvre pas l'application, et un e-mail de paiement sans lien ne peut pas servir de modèle à un hameçonnage.
 */
export function reminderEmail(r: Reminder) {
  const date = (d: Date) => new Intl.DateTimeFormat('fr-FR', { dateStyle: 'long', timeZone: r.timezone }).format(d);
  const company = r.companyName.replace(/\s+/g, ' ');
  const when = r.daysLeft <= 0 ? 'aujourd\'hui' : r.daysLeft === 1 ? 'demain' : `dans ${r.daysLeft} jours`;
  const c = content(r, company, date, when);
  const greeting = r.firstName ? `Bonjour ${r.firstName},` : 'Bonjour,';
  const footer = `Vous recevez ce message car vous gérez l'abonnement pour ${company}. Jobely ne vous demandera jamais votre code de paiement par e-mail.`;
  return {
    subject: c.subject,
    html: emailLayout({
      title: 'Votre abonnement Jobely', preheader: c.preheader, greeting, heading: c.subject,
      body: `${emailParagraph(c.main)}\n${emailSteps(c.steps)}\n${emailParagraph(c.after)}`, footer,
    }),
    text: `${greeting}\n\n${c.subject}.\n\n${c.main}\n\n${c.steps.map((s, i) => `${i + 1}. ${s}`).join('\n')}\n\n${c.after}\n\n${footer}`,
  };
}
