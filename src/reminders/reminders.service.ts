import { Inject, Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { sql } from 'kysely';
import { APP_ENV } from '../config/config.module';
import type { AppEnv } from '../config/env';
import { DbService } from '../database/db.service';
import { EmailSender } from '../email/email-sender';
import { Reminder, reminderEmail } from './reminder-email';

const EVERY_MS = 15 * 60_000;
const BATCH = 20; // 20 envois de 10 s au plus : bien en dessous des 30 minutes de réservation

/**
 * Rappels d'abonnement : fin d'essai, échéance, retard de paiement. La base décide qui relancer et réserve chaque envoi : la tâche peut
 * tourner sur plusieurs instances ou redémarrer sans doublon.
 */
@Injectable()
export class RemindersService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(RemindersService.name);
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(
    @Inject(APP_ENV) private readonly env: AppEnv, private readonly db: DbService, private readonly email: EmailSender,
  ) {}

  onApplicationBootstrap(): void {
    if (this.env.nodeEnv === 'test') return; // les tests appellent run() eux-mêmes
    if (!this.email.configured) {
      this.logger.warn('Rappels d\'abonnement désactivés : Brevo n\'est pas configuré.');
      return;
    }
    this.timer = setInterval(() => void this.tick(), EVERY_MS);
    void this.tick();
  }

  onModuleDestroy(): void {
    clearInterval(this.timer);
  }

  private async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const { sent, failed } = await this.run();
      if (sent || failed) this.logger.log(`Rappels d'abonnement : ${sent} envoyé(s), ${failed} en échec.`);
    } catch (e) {
      this.logger.error(`Rappels d'abonnement interrompus (${(e as Error).name})`);
    } finally {
      this.running = false;
    }
  }

  /** Envoie tout ce qui est dû. Un échec n'arrête pas les autres : il sera retenté après 30 minutes. */
  async run(): Promise<{ sent: number; failed: number }> {
    const total = { sent: 0, failed: 0 };
    if (!this.email.configured) return total; // rien n'est réservé : le palier reste à envoyer
    for (;;) {
      const batch = await this.db.withScheduler((trx) => sql<Reminder & { id: string; email: string }>`
        select o_id as id, o_kind as kind, o_email as email, o_first_name as "firstName", o_company_name as "companyName", o_plan_name as "planName",
               o_ends_at as "endsAt", o_grace_ends_at as "graceEndsAt", o_timezone as timezone, o_days_left as "daysLeft"
        from billing.claim_reminders(${BATCH})`.execute(trx));
      for (const r of batch.rows) {
        try {
          await this.email.send({ to: { email: r.email, name: r.firstName ?? undefined }, ...reminderEmail(r) });
        } catch {
          total.failed++; // détail déjà journalisé par EmailSender, sans adresse
          continue;
        }
        await this.db.withScheduler((trx) => sql`select billing.mark_reminder_sent(${r.id})`.execute(trx));
        total.sent++;
      }
      if (batch.rows.length < BATCH) return total;
    }
  }
}
