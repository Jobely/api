import { emailLayout, emailParagraph } from '../email/email-layout';

const BY = {
  self: 'vient d\'être désactivée depuis votre compte',
  company: 'vient d\'être réinitialisée par votre entreprise, et tous vos appareils ont été déconnectés',
  support: 'vient d\'être réinitialisée par l\'équipe Jobely à votre demande, et tous vos appareils ont été déconnectés',
};

export function mfaRemovedEmail(by: keyof typeof BY, firstName: string | null, contact: string | undefined) {
  const greeting = firstName ? `Bonjour ${firstName},` : 'Bonjour,';
  const main = `La double authentification de votre compte Jobely ${BY[by]}. Votre mot de passe suffit maintenant pour vous connecter : réactivez-la dès que possible depuis votre profil.`;
  const footer = `Ce n'était pas prévu ? Changez votre mot de passe${contact ? `, et écrivez-nous sans attendre : ${contact}` : ', et prévenez votre entreprise'}.`;
  return {
    subject: 'La double authentification de votre compte a été retirée',
    html: emailLayout({
      title: 'Double authentification', preheader: 'Votre mot de passe suffit maintenant pour vous connecter.', greeting, heading: 'Double authentification retirée',
      body: emailParagraph(main), footer,
    }),
    text: `${greeting}\n\n${main}\n\n${footer}`,
  };
}
