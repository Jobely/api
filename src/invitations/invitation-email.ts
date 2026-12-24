import { escapeHtml } from '../email/email-sender';

/** Contenu de l'e-mail d'invitation. Les noms sont saisis par l'entreprise : toujours échappés. */
export function invitationEmail(p: { firstName: string; companyName: string; link: string; days: number }) {
  const company = escapeHtml(p.companyName);
  const link = escapeHtml(p.link);
  return {
    subject: `${p.companyName.replace(/\s+/g, ' ')} vous invite sur Jobely`,
    html: `<!doctype html><html lang="fr"><body style="font-family:Arial,sans-serif;color:#1f2933;line-height:1.5">
<p>Bonjour ${escapeHtml(p.firstName)},</p>
<p><strong>${company}</strong> vous invite à rejoindre son espace sur Jobely.</p>
<p><a href="${link}" style="display:inline-block;padding:12px 20px;background:#1f4fd8;color:#ffffff;text-decoration:none;border-radius:6px">Accepter l'invitation</a></p>
<p>Si le bouton ne fonctionne pas, copiez cette adresse :<br>${link}</p>
<p>Ce lien est personnel et expire dans ${p.days} jours. Si vous ne connaissez pas cette entreprise, ignorez ce message.</p>
</body></html>`,
  };
}
