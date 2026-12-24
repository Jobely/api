export interface EmailMessage {
  to: { email: string; name?: string };
  subject: string;
  html: string;
  /** Version texte : lecteurs d'écran, messageries sans HTML, filtres antispam. */
  text?: string;
}

/** Envoi d'un e-mail transactionnel. Lève une erreur si le prestataire n'a pas accepté le message. */
export abstract class EmailSender {
  abstract readonly configured: boolean;
  abstract send(message: EmailMessage): Promise<void>;
}

export const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
