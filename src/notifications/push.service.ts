import { Inject, Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { sql } from 'kysely';
import { APP_ENV } from '../config/config.module';
import type { AppEnv } from '../config/env';
import { DbService } from '../database/db.service';
import type { RequestContext } from '../database/request-context';
import type { RegisterDeviceDto } from './dto/notification.dto';
import type { NotificationKind } from './notify';
import { PushSender } from './push-sender';
import { PushLocale, pushText } from './push-text';

const EVERY_MS = 10_000;
const BATCH = 20; // envoyés ensemble, 10 s au plus chacun : bien en dessous de la réservation d'une minute

interface Claim { family: string; installation: string; locale: PushLocale; notifications: string[]; kinds: NotificationKind[] }

/** Notifications sur le téléphone. La base décide quoi envoyer, à qui et quand : sans doublon entre plusieurs instances, ni perte au redémarrage. */
@Injectable()
export class PushService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(PushService.name);
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(@Inject(APP_ENV) private readonly env: AppEnv, private readonly db: DbService, private readonly sender: PushSender) {}

  onApplicationBootstrap(): void {
    if (this.env.nodeEnv === 'test') return; // les tests appellent run() eux-mêmes
    if (!this.sender.configured) {
      this.logger.warn('Notifications sur le téléphone désactivées : Firebase n\'est pas configuré.');
      return;
    }
    this.timer = setInterval(() => void this.tick(), EVERY_MS);
  }

  onModuleDestroy(): void {
    clearInterval(this.timer);
  }

  /** `enabled: false` : ce serveur n'envoie rien, l'application n'a donc rien à proposer. */
  async register(ctx: RequestContext, dto: RegisterDeviceDto): Promise<{ enabled: boolean }> {
    return this.db.withContext(ctx, async (trx) => {
      if (this.sender.configured) {
        await sql`select platform.register_push_device(${ctx.sessionId}, ${dto.installationId}, ${dto.platform}, ${dto.locale})`.execute(trx);
      }
      return { enabled: this.sender.configured };
    });
  }

  private async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const { sent, failed } = await this.run();
      if (sent || failed) this.logger.log(`Notifications sur le téléphone : ${sent} envoyée(s), ${failed} en échec.`);
    } catch (e) {
      this.logger.error(`Envoi des notifications interrompu (${(e as Error).name})`);
    } finally {
      this.running = false;
    }
  }

  async run(): Promise<{ sent: number; failed: number }> {
    const total = { sent: 0, failed: 0 };
    if (!this.sender.configured) return total;
    for (;;) {
      const { rows } = await this.db.withScheduler((trx) => sql<Claim>`
        select o_family as family, o_installation as installation, o_locale as locale, o_notifications as notifications, o_kinds as kinds
        from platform.claim_pushes(${BATCH})`.execute(trx));
      const results = await Promise.allSettled(rows.map((c) => this.deliver(c)));
      for (const r of results) {
        if (r.status === 'rejected') total.failed++; // déjà journalisé ; la base le proposera de nouveau
        else if (r.value === 'sent') total.sent++;
      }
      if (rows.length < BATCH) return total;
    }
  }

  private async deliver(c: Claim): Promise<'sent' | 'gone'> {
    const [latest, ...others] = c.notifications;
    const result = await this.sender.send({
      installation: c.installation, tag: latest, notificationId: others.length ? undefined : latest, ...pushText(c.kinds, c.locale),
    });
    await this.db.withScheduler((trx) => (result === 'gone'
      ? sql`select platform.forget_push_device(${c.family}, ${c.installation})`
      : sql`select platform.finish_push(${c.family}, ${sql.val(c.notifications)}::uuid[])`).execute(trx));
    return result;
  }
}
