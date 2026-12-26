import { Injectable, Logger } from '@nestjs/common';
import { sql } from 'kysely';
import { AuthService, ClientMeta } from '../auth/auth.service';
import { assertRecentPassword } from '../auth/recent-password';
import { DbService, OWN_ACCOUNT, Trx } from '../database/db.service';
import type { RequestContext } from '../database/request-context';
import { EmailMessage, EmailSender } from '../email/email-sender';
import { accountDeletedEmail, deletionPlannedEmail } from './deletion-email';
import type { DeleteAccountDto } from './dto/delete-account.dto';

/** Temps laissé au propriétaire pour changer d'avis, et à chacun pour exporter ses données. */
export const DELETION_DAYS = 30;

export interface DeletionPreview {
  /** `account` : effacé aussitôt. `company` : l'entreprise part avec le compte, après `days` jours. */
  effect: 'account' | 'company';
  days: number;
  companies: { name: string; people: number; keepsInvoices: boolean }[];
  /** Déjà demandée : date prévue. */
  plannedAt: string | null;
}
export type DeletionResult = { status: 'deleted' } | { status: 'planned'; plannedAt: string; companies: string[] };

/** Suppression de son propre compte. Les règles sont dans la base (platform.delete_own_account) ; possible même sans abonnement actif. */
@Injectable()
export class AccountDeletionService {
  private readonly logger = new Logger(AccountDeletionService.name);

  constructor(private readonly db: DbService, private readonly auth: AuthService, private readonly mailer: EmailSender) {}

  preview(ctx: RequestContext): Promise<DeletionPreview> {
    return this.db.withContext(ctx, async (trx) => {
      const { rows } = await sql<{ name: string; people: number; keepsInvoices: boolean; plannedAt: Date | null }>`
        select o_name as name, o_people as people, o_keeps_invoices as "keepsInvoices", o_at as "plannedAt" from platform.preview_own_deletion()`.execute(trx);
      const planned = rows.map((r) => r.plannedAt).filter((d) => d !== null).sort((a, b) => b.getTime() - a.getTime())[0];
      return {
        effect: rows.length > 0 ? 'company' as const : 'account' as const, days: DELETION_DAYS,
        companies: rows.map(({ name, people, keepsInvoices }) => ({ name, people, keepsInvoices })), plannedAt: planned?.toISOString() ?? null,
      };
    }, OWN_ACCOUNT);
  }

  /** Depuis l'application ou le site, avec le mot de passe redonné il y a moins de 10 minutes. */
  async request(ctx: RequestContext, meta: ClientMeta): Promise<DeletionResult> {
    const done = await this.db.withContext(ctx, async (trx) => {
      await assertRecentPassword(trx, ctx);
      return this.apply(trx, ctx.userId, meta);
    }, OWN_ACCOUNT);
    return this.announce(ctx.userId, done);
  }

  /** Sans être connecté : page web, ou personne qui n'appartient plus à aucune entreprise et ne peut donc plus se connecter. */
  async withCredentials(dto: DeleteAccountDto, meta: ClientMeta): Promise<DeletionResult> {
    const { id: userId } = await this.auth.verifyCredentials(dto.email, dto.password, meta);
    await this.auth.assertSecondFactor(userId, dto.code, meta);
    return this.announce(userId, await this.db.withUser(userId, (trx) => this.apply(trx, userId, meta)));
  }

  async cancel(ctx: RequestContext, meta: ClientMeta): Promise<void> {
    await this.db.withContext(ctx, (trx) => sql`select platform.cancel_own_deletion(${meta.ip ?? null}::inet, ${meta.userAgent ?? null})`.execute(trx), OWN_ACCOUNT);
  }

  private async apply(trx: Trx, userId: string, meta: ClientMeta) {
    // L'adresse et le prénom sont lus avant : ils n'existeront plus après.
    const { rows: [person] } = await sql<{ email: string; firstName: string | null }>`
      select u.email::text as email, platform.own_first_name() as "firstName" from platform.user_account u where u.id = ${userId}`.execute(trx);
    const { rows: companies } = await sql<{ name: string; at: Date; created: boolean; date: string }>`
      select o_name as name, o_at as at, o_new as created, to_char(o_date, 'DD/MM/YYYY') as date
      from platform.delete_own_account(${DELETION_DAYS}, ${meta.ip ?? null}::inet, ${meta.userAgent ?? null})`.execute(trx);
    return { ...person, companies };
  }

  /** Hors transaction : une panne de messagerie n'annule pas une suppression déjà faite. */
  private async announce(userId: string, d: Awaited<ReturnType<AccountDeletionService['apply']>>): Promise<DeletionResult> {
    if (d.companies.length === 0) {
      this.logger.log(`Compte supprimé : ${userId}`); // identifiant seul : à refaire si une copie plus ancienne est restaurée (README)
      await this.send({ to: { email: d.email, name: d.firstName ?? undefined }, ...accountDeletedEmail(d.firstName) });
      return { status: 'deleted' };
    }
    const last = d.companies.reduce((a, b) => (b.at > a.at ? b : a));
    const names = d.companies.map((c) => c.name);
    if (d.companies.some((c) => c.created)) await this.send({ to: { email: d.email, name: d.firstName ?? undefined }, ...deletionPlannedEmail(d.firstName, names, last.date) });
    return { status: 'planned', plannedAt: last.at.toISOString(), companies: names };
  }

  private async send(message: EmailMessage): Promise<void> {
    if (!this.mailer.configured) return;
    await this.mailer.send(message).catch(() => this.logger.warn('E-mail de suppression non envoyé.'));
  }
}
