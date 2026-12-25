import { CODE_LIMITS, emailCode, emailLayout, emailParagraph } from '../email/email-layout';

export function verificationEmail(firstName: string | null, code: string) {
  const greeting = firstName ? `Bonjour ${firstName},` : 'Bonjour,';
  const intro = 'Saisissez ce code dans l\'application Jobely pour confirmer que cette adresse est bien la vôtre :';
  const footer = 'Vous n\'avez pas de compte Jobely ? Ignorez ce message : sans ce code, votre adresse ne peut pas être confirmée.';
  return {
    subject: 'Confirmez votre adresse e-mail',
    html: emailLayout({
      title: 'Adresse e-mail', preheader: 'Le code est valable 15 minutes.', greeting, heading: 'Confirmez votre adresse e-mail',
      body: `${emailParagraph(intro)}\n${emailCode(code)}\n${emailParagraph(CODE_LIMITS)}`, footer,
    }),
    text: `${greeting}\n\n${intro}\n\n${code}\n\n${CODE_LIMITS}\n\n${footer}`,
  };
}

/** Envoyé à l'ancienne adresse, qui ne peut plus servir à retrouver le compte : d'où le contact. La nouvelle n'est pas citée. */
export function addressChangedEmail(contact: string | undefined) {
  const main = 'Votre compte Jobely utilise maintenant une autre adresse e-mail. Celle-ci ne permet plus de s\'y connecter.';
  const footer = `Ce n'était pas vous ? Changez votre mot de passe dans l'application si vous y êtes encore connecté${contact ? `, et écrivez-nous sans attendre : ${contact}` : ', et prévenez votre entreprise'}.`;
  return {
    subject: 'L\'adresse e-mail de votre compte Jobely a changé',
    html: emailLayout({
      title: 'Adresse changée', preheader: 'Cette adresse n\'est plus celle de votre compte.', greeting: 'Bonjour,', heading: 'Votre adresse e-mail a changé',
      body: emailParagraph(main), footer,
    }),
    text: `Bonjour,\n\n${main}\n\n${footer}`,
  };
}
