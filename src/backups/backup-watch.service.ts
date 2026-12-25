import { Inject, Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { sql } from 'kysely';
import { APP_ENV } from '../config/config.module';
import type { AppEnv } from '../config/env';
import { DbService } from '../database/db.service';
import { emailLayout, emailParagraph } from '../email/email-layout';
import { EmailMessage, EmailSender } from '../email/email-sender';

const EVERY_MS = 60 * 60_000;

/**
 * Prévient si aucune sauvegarde n'est arrivée depuis 26 heures. Le service de sauvegarde (dossier backup/) signale lui-même ses
 * échecs ; celui-ci couvre le cas où il ne démarre plus du tout.
 */
@Injectable()
export class BackupWatchService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(BackupWatchService.name);
  private timer?: NodeJS.Timeout;

  constructor(@Inject(APP_ENV) private readonly env: AppEnv, private readonly db: DbService, private readonly email: EmailSender) {}

  onApplicationBootstrap(): void {
    if (!this.env.automaticTasks) return;
    if (!this.env.alertEmail || !this.email.configured) {
      this.logger.warn('Sauvegardes non surveillées : ALERT_EMAIL ou Brevo n\'est pas configuré.');
      return;
    }
    this.timer = setInterval(() => void this.tick(), EVERY_MS);
    void this.tick();
  }

  onModuleDestroy(): void {
    clearInterval(this.timer);
  }

  private async tick(): Promise<void> {
    try {
      if (await this.run()) this.logger.error('Aucune sauvegarde récente : alerte envoyée.');
    } catch (e) {
      this.logger.error(`Contrôle des sauvegardes interrompu (${(e as Error).name})`);
    }
  }

  /** Renvoie true si une alerte est partie : une par jour au plus. Envoi en échec : retenté à l'heure suivante. */
  async run(): Promise<boolean> {
    if (!this.env.alertEmail || !this.email.configured) return false;
    const { rows: [missing] } = await this.db.withScheduler((trx) =>
      sql<{ lastAt: Date | null }>`select o_last_at as "lastAt" from platform.missing_backup()`.execute(trx));
    if (!missing) return false;
    await this.email.send({ to: { email: this.env.alertEmail }, ...missingBackupEmail(missing.lastAt) });
    await this.db.withScheduler((trx) => sql`select platform.backup_alert_sent()`.execute(trx));
    return true;
  }
}

function missingBackupEmail(lastAt: Date | null): Omit<EmailMessage, 'to'> {
  const last = lastAt
    ? `La dernière copie date du ${lastAt.toLocaleString('fr-FR', { dateStyle: 'long', timeStyle: 'short', timeZone: 'UTC' })} (heure UTC).`
    : 'Aucune copie n\'a encore été enregistrée.';
  const todo = 'Vérifiez que le service de sauvegarde est actif, consultez ses journaux, puis lancez une copie à la main. Cette alerte revient chaque jour tant qu\'aucune copie n\'arrive.';
  const subject = 'Aucune sauvegarde récente de Jobely';
  return {
    subject, text: `${subject}\n\n${last}\n\n${todo}`,
    html: emailLayout({
      title: subject, preheader: last, greeting: 'Équipe Jobely,', heading: subject, body: emailParagraph(last) + emailParagraph(todo),
      footer: 'Message automatique de surveillance.',
    }),
  };
}
