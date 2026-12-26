import { Inject, Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { sql } from 'kysely';
import { describeError } from '../common/unexpected-error.filter';
import { APP_ENV } from '../config/config.module';
import type { AppEnv } from '../config/env';
import { DbService } from '../database/db.service';
import { EmailSender } from '../email/email-sender';
import { companyDeletedEmail } from './deletion-email';

const EVERY_MS = 60 * 60_000;

/** Efface les entreprises dont la date est passée ; la règle est dans la base (platform.purge_next_company). Une transaction par entreprise. */
@Injectable()
export class CompanyPurgeService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(CompanyPurgeService.name);
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(@Inject(APP_ENV) private readonly env: AppEnv, private readonly db: DbService, private readonly mailer: EmailSender) {}

  onApplicationBootstrap(): void {
    if (!this.env.automaticTasks) return;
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
      await this.run();
    } catch (e) {
      this.logger.error(`Suppression d'entreprise interrompue · ${describeError(e)}`);
    } finally {
      this.running = false;
    }
  }

  async run(): Promise<number> {
    for (let count = 0; ; count++) {
      const { rows: [c] } = await this.db.withScheduler(async (trx) => {
        await sql`set local statement_timeout = '10min'`.execute(trx); // des années de données, contre 15 s pour une requête ordinaire
        return sql<{ id: string; name: string; owner: string; email: string | null; firstName: string | null; keptInvoices: boolean }>`
          select o_company as id, o_name as name, o_owner as owner, o_email as email, o_first_name as "firstName", o_kept_invoices as "keptInvoices"
          from platform.purge_next_company()`.execute(trx);
      });
      if (!c) return count;
      this.logger.log(`Entreprise supprimée : ${c.id} (propriétaire ${c.owner})`); // identifiants seuls : voir « Restaurer » dans le README
      if (c.email && this.mailer.configured) {
        await this.mailer.send({ to: { email: c.email, name: c.firstName ?? undefined }, ...companyDeletedEmail(c.firstName, c.name, c.keptInvoices) })
          .catch(() => this.logger.warn('E-mail de suppression non envoyé.'));
      }
    }
  }
}
