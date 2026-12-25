import { emailLayout, emailParagraph } from '../email/email-layout';

const hello = (firstName: string | null) => (firstName ? `Bonjour ${firstName},` : 'Bonjour,');

/** Le code n'est pas dans l'objet : il s'afficherait sur un écran verrouillé. */
export function resetCodeEmail(firstName: string | null, code: string) {
  const intro = 'Saisissez ce code dans l\'application Jobely pour choisir un nouveau mot de passe :';
  const limits = 'Il est valable 15 minutes et ne sert qu\'une fois. Ne le donnez à personne : Jobely ne vous le demandera jamais.';
  const footer = 'Vous n\'avez rien demandé ? Ignorez ce message : votre mot de passe ne change pas.';
  return {
    subject: 'Votre code pour changer de mot de passe',
    html: emailLayout({
      title: 'Mot de passe oublié', preheader: 'Le code est valable 15 minutes.', greeting: hello(firstName), heading: 'Mot de passe oublié',
      body: `${emailParagraph(intro)}
<p style="margin:0 0 24px;padding:18px 0;background:#eef2ff;border-radius:14px;text-align:center;font-size:32px;line-height:40px;font-weight:700;letter-spacing:8px;color:#4f46e5">${code}</p>
${emailParagraph(limits)}`,
      footer,
    }),
    text: `${hello(firstName)}\n\n${intro}\n\n${code}\n\n${limits}\n\n${footer}`,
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
