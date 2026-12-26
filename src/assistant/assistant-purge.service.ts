import { Inject, Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { sql } from 'kysely';
import { APP_ENV } from '../config/config.module';
import type { AppEnv } from '../config/env';
import { DbService } from '../database/db.service';

const EVERY_MS = 24 * 60 * 60_000;

/** Efface les conversations avec Jobe ; la durée de conservation est décidée par la base (platform.purge_assistant). */
@Injectable()
export class AssistantPurgeService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(AssistantPurgeService.name);
  private timer?: NodeJS.Timeout;

  constructor(@Inject(APP_ENV) private readonly env: AppEnv, private readonly db: DbService) {}

  onApplicationBootstrap(): void {
    if (!this.env.automaticTasks) return;
    this.timer = setInterval(() => void this.tick(), EVERY_MS);
    void this.tick();
  }

  onModuleDestroy(): void {
    clearInterval(this.timer);
  }

  private async tick(): Promise<void> {
    try {
      await this.run();
    } catch (e) {
      this.logger.error(`Nettoyage des conversations interrompu (${(e as Error).name})`);
    }
  }

  async run(): Promise<number> {
    const { rows } = await this.db.withScheduler((trx) => sql<{ n: number }>`select platform.purge_assistant() as n`.execute(trx));
    return rows[0].n;
  }
}
