import { CODE_LIMITS, emailCode, emailLayout, emailParagraph } from '../email/email-layout';

const hello = (firstName: string | null) => (firstName ? `Bonjour ${firstName},` : 'Bonjour,');

export function resetCodeEmail(firstName: string | null, code: string) {
  const intro = 'Saisissez ce code dans l\'application Jobely pour choisir un nouveau mot de passe :';
  const footer = 'Vous n\'avez rien demandé ? Ignorez ce message : votre mot de passe ne change pas.';
  return {
    subject: 'Votre code pour changer de mot de passe',
    html: emailLayout({
      title: 'Mot de passe oublié', preheader: 'Le code est valable 15 minutes.', greeting: hello(firstName), heading: 'Mot de passe oublié',
      body: `${emailParagraph(intro)}\n${emailCode(code)}\n${emailParagraph(CODE_LIMITS)}`,
      footer,
    }),
    text: `${hello(firstName)}\n\n${intro}\n\n${code}\n\n${CODE_LIMITS}\n\n${footer}`,
  };
}

export function passwordChangedEmail(firstName: string | null) {
  const main = 'Le mot de passe de votre compte Jobely vient d\'être changé, et tous vos appareils ont été déconnectés. Connectez-vous avec le nouveau mot de passe.';
  const footer = 'Ce n\'était pas vous ? Quelqu\'un a peut-être accès à votre messagerie : changez d\'abord son mot de passe, puis utilisez « Mot de passe oublié » dans Jobely.';
  return {
    subject: 'Votre mot de passe Jobely a été changé',
    html: emailLayout({
      title: 'Mot de passe changé', preheader: 'Tous vos appareils ont été déconnectés.', greeting: hello(firstName), heading: 'Votre mot de passe a été changé',
      body: emailParagraph(main), footer,
    }),
    text: `${hello(firstName)}\n\n${main}\n\n${footer}`,
  };
}
