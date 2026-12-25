import { Inject, Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { sql } from 'kysely';
import { APP_ENV } from '../config/config.module';
import type { AppEnv } from '../config/env';
import { DbService } from '../database/db.service';

const EVERY_MS = 5 * 60_000;

/**
 * Rappels réglés par l'entreprise : heures non déclarées, demandes en attente, mois à clôturer. La base décide qui prévenir et quand
 * (platform.send_reminders) ; elle évite les doublons entre plusieurs instances ou après un redémarrage.
 */
@Injectable()
export class TeamRemindersService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(TeamRemindersService.name);
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(@Inject(APP_ENV) private readonly env: AppEnv, private readonly db: DbService) {}

  onApplicationBootstrap(): void {
    if (this.env.nodeEnv === 'test') return; // les tests appellent run() eux-mêmes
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
      const sent = await this.run();
      if (sent) this.logger.log(`Rappels aux équipes : ${sent}.`);
    } catch (e) {
      this.logger.error(`Rappels aux équipes interrompus (${(e as Error).name})`);
    } finally {
      this.running = false;
    }
  }

  /** Une entreprise par transaction : l'échec de l'une n'empêche pas les autres. */
  async run(): Promise<number> {
    let sent = 0;
    for (;;) {
      const { rows: [company] } = await this.db.withScheduler((trx) => sql<{ id: string; sent: number; error: string | null }>`
        select o_company as id, o_sent as sent, o_error as error from platform.send_reminders()`.execute(trx));
      if (!company) return sent;
      if (company.error) this.logger.error(`Rappels de l'entreprise ${company.id} non envoyés aujourd'hui (${company.error})`);
      sent += company.sent;
    }
  }
}
