import { emailLayout, emailParagraph, emailSteps } from '../email/email-layout';

const hello = (firstName: string | null) => (firstName ? `Bonjour ${firstName},` : 'Bonjour,');
const list = (names: string[]) => names.join(', ');

export function accountDeletedEmail(firstName: string | null) {
  const main = 'Votre compte Jobely est supprimé. Votre adresse, votre mot de passe, vos appareils et vos échanges avec Jobe ont été effacés.';
  const kept = 'Votre fiche, vos heures, vos absences et votre paie restent à votre entreprise, qui doit les conserver. Adressez-vous à elle pour toute question.';
  const footer = 'Ce n\'était pas vous ? Votre entreprise peut vous inviter de nouveau. Changez aussi le mot de passe de votre messagerie.';
  return {
    subject: 'Votre compte Jobely est supprimé',
    html: emailLayout({ title: 'Compte supprimé', preheader: 'Vos données de connexion ont été effacées.', greeting: hello(firstName), heading: 'Votre compte est supprimé',
      body: `${emailParagraph(main)}\n${emailParagraph(kept)}`, footer }),
    text: `${hello(firstName)}\n\n${main}\n\n${kept}\n\n${footer}`,
  };
}

export function deletionPlannedEmail(firstName: string | null, companies: string[], date: string) {
  const main = `${list(companies)} et votre compte Jobely seront supprimés le ${date}. Jusque-là, tout fonctionne comme avant.`;
  const steps = [
    'Avant cette date, exportez ce que vous devez garder : récapitulatifs de paie, heures, absences. La loi peut vous demander de les conserver.',
    'Prévenez votre équipe : ses comptes seront supprimés aussi. Chacun peut exporter ses données dans son profil.',
    'Vous changez d\'avis ? Ouvrez Jobely, puis Profil, « Supprimer mon compte », « Annuler la suppression ».',
  ];
  const footer = 'Ce n\'était pas vous ? Annulez la suppression dans Jobely, puis changez votre mot de passe.';
  return {
    subject: `Suppression prévue le ${date}`,
    html: emailLayout({ title: 'Suppression prévue', preheader: `Vous pouvez annuler jusqu'au ${date}.`, greeting: hello(firstName), heading: `Suppression prévue le ${date}`,
      body: `${emailParagraph(main)}\n${emailSteps(steps)}`, footer }),
    text: `${hello(firstName)}\n\n${main}\n\n${steps.map((s) => `- ${s}`).join('\n')}\n\n${footer}`,
  };
}

export function companyDeletedEmail(firstName: string | null, company: string, keptInvoices: boolean) {
  const main = `${company} et les comptes de son équipe ont été supprimés de Jobely, comme vous l'aviez demandé.`;
  const kept = keptInvoices ? 'Jobely garde seulement le nom de l\'entreprise et ses factures payées, pour sa comptabilité.' : 'Jobely n\'a rien gardé.';
  const footer = 'Une donnée effacée peut rester environ six mois dans nos copies de sécurité chiffrées, sans être utilisée.';
  return {
    subject: `${company} est supprimée de Jobely`,
    html: emailLayout({ title: 'Entreprise supprimée', preheader: 'La suppression que vous aviez demandée est faite.', greeting: hello(firstName), heading: 'La suppression est faite',
      body: `${emailParagraph(main)}\n${emailParagraph(kept)}`, footer }),
    text: `${hello(firstName)}\n\n${main}\n\n${kept}\n\n${footer}`,
  };
}
