import { Inject, Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { sql } from 'kysely';
import { APP_ENV } from '../config/config.module';
import type { AppEnv } from '../config/env';
import { DbService } from '../database/db.service';

const EVERY_MS = 60 * 60_000;

/** Crédite les jours acquis à la fin de chaque mois. La base décide et évite les doublons, même sur plusieurs instances. */
@Injectable()
export class LeaveCreditService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(LeaveCreditService.name);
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
      const credited = await this.run();
      if (credited) this.logger.log(`Congés acquis : ${credited} crédit(s).`);
    } catch (e) {
      this.logger.error(`Crédit des congés interrompu (${(e as Error).name})`);
    }
  }

  async run(): Promise<number> {
    const { rows } = await this.db.withScheduler((trx) => sql<{ n: number }>`select absence.credit_leave() as n`.execute(trx));
    return rows[0].n;
  }
}
