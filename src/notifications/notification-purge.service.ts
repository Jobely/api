import { Inject, Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { sql } from 'kysely';
import { APP_ENV } from '../config/config.module';
import type { AppEnv } from '../config/env';
import { DbService } from '../database/db.service';

const EVERY_MS = 24 * 60 * 60_000;

/** Efface les anciennes notifications ; la durée de conservation est décidée par la base (platform.purge_notifications). */
@Injectable()
export class NotificationPurgeService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(NotificationPurgeService.name);
  private timer?: NodeJS.Timeout;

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
    try {
      const purged = await this.run();
      if (purged) this.logger.log(`Notifications anciennes effacées : ${purged}.`);
    } catch (e) {
      this.logger.error(`Nettoyage des notifications interrompu (${(e as Error).name})`);
    }
  }

  async run(): Promise<number> {
    const { rows } = await this.db.withScheduler((trx) => sql<{ n: number }>`select platform.purge_notifications() as n`.execute(trx));
    return rows[0].n;
  }
}
