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
