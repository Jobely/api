import { emailLayout, emailParagraph, emailSteps } from '../email/email-layout';
import { escapeHtml } from '../email/email-sender';

const STEPS = [
  'Acceptez l\'invitation : votre mot de passe provisoire s\'affiche.',
  'Ouvrez l\'application Jobely sur votre téléphone.',
  'Connectez-vous, puis choisissez votre propre mot de passe.',
];

/** E-mail d'invitation. Les noms sont saisis par l'entreprise : toujours échappés. */
export function invitationEmail(p: { firstName: string; companyName: string; link: string; days: number }) {
  const link = escapeHtml(p.link);
  const footer = `Ce lien est personnel et valable ${p.days} jours : ne le transférez pas. Si vous ne connaissez pas ${p.companyName}, ignorez ce message.`;
  return {
    subject: `${p.companyName.replace(/\s+/g, ' ')} vous invite sur Jobely`,
    html: emailLayout({
      title: 'Invitation Jobely',
      preheader: `Acceptez l'invitation pour créer votre accès. Le lien est valable ${p.days} jours.`,
      greeting: `Bonjour ${p.firstName},`,
      heading: `${p.companyName} vous invite sur Jobely`,
      body: `${emailParagraph('Jobely est l\'application que votre entreprise utilise pour gérer son équipe. Acceptez l\'invitation pour créer votre accès.')}
<table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 0 28px"><tr><td style="background:#4f46e5;border-radius:999px"><a href="${link}" style="display:inline-block;padding:15px 30px;font-size:16px;line-height:20px;font-weight:600;color:#ffffff;text-decoration:none">Accepter l'invitation</a></td></tr></table>
${emailSteps(STEPS)}
<p style="margin:10px 0 0;padding:20px 0 0;border-top:1px solid #e4e7ec;font-size:13px;line-height:20px;color:#667085">Le bouton ne fonctionne pas ? Copiez cette adresse dans votre navigateur :<br><a href="${link}" style="color:#4f46e5;word-break:break-all">${link}</a></p>`,
      footer,
    }),
    text: `Bonjour ${p.firstName},

${p.companyName} vous invite sur Jobely, l'application que votre entreprise utilise pour gérer son équipe.

Accepter l'invitation : ${p.link}

${STEPS.map((s, i) => `${i + 1}. ${s}`).join('\n')}

${footer}`,
  };
}
