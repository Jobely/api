import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import { APP_ENV } from '../config/config.module';
import type { AppEnv } from '../config/env';
import { DbService } from '../database/db.service';

const DAYS = 30;

/** Consommation de Jobe, toutes entreprises confondues : des totaux par jour, jamais une conversation ni une personne. */
@Injectable()
export class AdminAssistantService {
  constructor(@Inject(APP_ENV) private readonly env: AppEnv, private readonly db: DbService) {}

  usage() {
    return this.db.withAdmin(async (trx) => {
      const { rows } = await sql<{ day: string; messages: number; inputTokens: number; outputTokens: number }>`
        select used_on::text as day, messages::integer as messages, input_tokens::float8 as "inputTokens", output_tokens::float8 as "outputTokens"
        from platform.ai_daily_total order by used_on desc limit ${DAYS}`.execute(trx);
      return { model: this.env.assistant?.model ?? null, dailyLimit: this.env.assistantDailyTotal, days: rows };
    });
  }
}
