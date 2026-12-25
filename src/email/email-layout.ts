import { escapeHtml } from './email-sender';

/**
 * Habillage commun des e-mails, à la charte Jobely. Tableaux et styles en ligne : seuls formats fiables dans les
 * messageries ; nom écrit en texte, car beaucoup bloquent les images.
 * `preheader`, `greeting`, `heading` et `footer` sont du texte, échappé ici ; `body` est du HTML déjà sûr.
 */
export function emailLayout(p: { title: string; preheader: string; greeting: string; heading: string; body: string; footer: string }): string {
  return `<!doctype html>
<html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><title>${escapeHtml(p.title)}</title></head>
<body style="margin:0;padding:0;background:#f7f8fa;font-family:Inter,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#101828">
<div style="display:none;max-height:0;overflow:hidden">${escapeHtml(p.preheader)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f7f8fa"><tr><td align="center" style="padding:32px 16px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#ffffff;border:1px solid #e4e7ec;border-radius:20px;overflow:hidden">
<tr><td style="background:#0b1020;padding:24px 32px;font-size:24px;line-height:32px;font-weight:700;color:#ffffff">Jobely</td></tr>
<tr><td style="padding:32px">
<p style="margin:0 0 4px;font-size:15px;line-height:22px;color:#667085">${escapeHtml(p.greeting)}</p>
<h1 style="margin:0 0 16px;font-size:24px;line-height:31px;font-weight:700;color:#101828">${escapeHtml(p.heading)}</h1>
${p.body}
</td></tr></table>
<p style="max-width:520px;margin:20px auto 0;font-size:13px;line-height:20px;color:#667085">${escapeHtml(p.footer)}</p>
</td></tr></table>
</body></html>`;
}

export const emailParagraph = (text: string) =>
  `<p style="margin:0 0 24px;font-size:16px;line-height:25px;color:#344054">${escapeHtml(text)}</p>`;

/** Code à recopier, en grand. Ne jamais le mettre dans l'objet : il s'afficherait sur un écran verrouillé. */
export const emailCode = (code: string) =>
  `<p style="margin:0 0 24px;padding:18px 0;background:#eef2ff;border-radius:14px;text-align:center;font-size:32px;line-height:40px;font-weight:700;letter-spacing:8px;color:#4f46e5">${escapeHtml(code)}</p>`;

export const CODE_LIMITS = 'Il est valable 15 minutes et ne sert qu\'une fois. Ne le donnez à personne : Jobely ne vous le demandera jamais.';

export const emailSteps = (steps: string[]) => `<table role="presentation" width="100%" cellpadding="0" cellspacing="0">
${steps.map((text, i) => `<tr>
<td width="40" valign="top" style="padding:0 0 14px"><div style="width:28px;height:28px;line-height:28px;border-radius:14px;background:#eef2ff;color:#4f46e5;font-weight:700;font-size:14px;text-align:center">${i + 1}</div></td>
<td valign="top" style="padding:3px 0 14px;font-size:15px;line-height:22px;color:#344054">${escapeHtml(text)}</td></tr>`).join('\n')}
</table>`;
