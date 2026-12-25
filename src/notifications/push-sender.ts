export interface PushMessage {
  /** Identifiant d'installation Firebase du téléphone. */
  installation: string;
  /** Notification à ouvrir ; absente s'il y en a plusieurs. La seule donnée transmise avec le texte général. */
  notificationId?: string;
  /** Un envoi refait avec la même étiquette remplace le précédent au lieu de s'afficher deux fois. */
  tag: string;
  title: string;
  body: string;
}

/** Envoi vers un téléphone. `gone` : l'application n'y est plus. Lève une erreur si l'envoi est à refaire. */
export abstract class PushSender {
  abstract readonly configured: boolean;
  abstract send(message: PushMessage): Promise<'sent' | 'gone'>;
}
