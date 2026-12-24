import { escapeHtml } from '../email/email-sender';

/**
 * E-mail d'invitation à la charte Jobely. Tableaux et styles en ligne : seuls formats fiables dans les messageries ;
 * nom écrit en texte, car beaucoup bloquent les images. Les noms sont saisis par l'entreprise : toujours échappés.
 */
export function invitationEmail(p: { firstName: string; companyName: string; link: string; days: number }) {
  const company = escapeHtml(p.companyName);
  const firstName = escapeHtml(p.firstName);
  const link = escapeHtml(p.link);
  const font = 'font-family:Inter,Segoe UI,Roboto,Helvetica,Arial,sans-serif';
  const step = (n: number, text: string) => `<tr>
<td width="40" valign="top" style="padding:0 0 14px"><div style="width:28px;height:28px;line-height:28px;border-radius:14px;background:#eef2ff;color:#4f46e5;font-weight:700;font-size:14px;text-align:center">${n}</div></td>
<td valign="top" style="padding:3px 0 14px;font-size:15px;line-height:22px;color:#344054">${text}</td></tr>`;
  return {
    subject: `${p.companyName.replace(/\s+/g, ' ')} vous invite sur Jobely`,
    html: `<!doctype html>
<html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><title>Invitation Jobely</title></head>
<body style="margin:0;padding:0;background:#f7f8fa;${font};color:#101828">
<div style="display:none;max-height:0;overflow:hidden">Acceptez l'invitation pour créer votre accès. Le lien est valable ${p.days} jours.</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f7f8fa"><tr><td align="center" style="padding:32px 16px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#ffffff;border:1px solid #e4e7ec;border-radius:20px;overflow:hidden">
<tr><td style="background:#0b1020;padding:24px 32px;font-size:24px;line-height:32px;font-weight:700;color:#ffffff">Jobely</td></tr>
<tr><td style="padding:32px">
<p style="margin:0 0 4px;font-size:15px;line-height:22px;color:#667085">Bonjour ${firstName},</p>
<h1 style="margin:0 0 16px;font-size:24px;line-height:31px;font-weight:700;color:#101828">${company} vous invite sur Jobely</h1>
<p style="margin:0 0 24px;font-size:16px;line-height:25px;color:#344054">Jobely est l'application que votre entreprise utilise pour gérer son équipe. Acceptez l'invitation pour créer votre accès.</p>
<table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 0 28px"><tr><td style="background:#4f46e5;border-radius:999px"><a href="${link}" style="display:inline-block;padding:15px 30px;font-size:16px;line-height:20px;font-weight:600;color:#ffffff;text-decoration:none">Accepter l'invitation</a></td></tr></table>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0">
${step(1, 'Acceptez l\'invitation : votre mot de passe provisoire s\'affiche.')}
${step(2, 'Ouvrez l\'application Jobely sur votre téléphone.')}
${step(3, 'Connectez-vous, puis choisissez votre propre mot de passe.')}
</table>
<p style="margin:10px 0 0;padding:20px 0 0;border-top:1px solid #e4e7ec;font-size:13px;line-height:20px;color:#667085">Le bouton ne fonctionne pas ? Copiez cette adresse dans votre navigateur :<br><a href="${link}" style="color:#4f46e5;word-break:break-all">${link}</a></p>
</td></tr></table>
<p style="max-width:520px;margin:20px auto 0;font-size:13px;line-height:20px;color:#667085">Ce lien est personnel et valable ${p.days} jours : ne le transférez pas. Si vous ne connaissez pas ${company}, ignorez ce message.</p>
</td></tr></table>
</body></html>`,
    text: `Bonjour ${p.firstName},

${p.companyName} vous invite sur Jobely, l'application que votre entreprise utilise pour gérer son équipe.

Accepter l'invitation : ${p.link}

1. Acceptez l'invitation : votre mot de passe provisoire s'affiche.
2. Ouvrez l'application Jobely sur votre téléphone.
3. Connectez-vous, puis choisissez votre propre mot de passe.

Ce lien est personnel et valable ${p.days} jours : ne le transférez pas. Si vous ne connaissez pas ${p.companyName}, ignorez ce message.`,
  };
}
