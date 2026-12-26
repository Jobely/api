import { Inject, Injectable, Logger } from '@nestjs/common';
import * as argon2 from 'argon2';
import { sql } from 'kysely';
import { writeAudit } from '../audit/audit';
import { AuthService, ClientMeta, SessionResponse } from '../auth/auth.service';
import { isStrongPassword } from '../auth/dto/auth.dto';
import { TokenService } from '../auth/token.service';
import { temporaryPassword } from './temporary-password';
import { apiError } from '../common/api-error';
import { mapPgError } from '../common/pg-error';
import { APP_ENV } from '../config/config.module';
import type { AppEnv } from '../config/env';
import { DbService, Trx } from '../database/db.service';
import type { RequestContext } from '../database/request-context';
import { lockEmployeeInScope } from '../employees/employee-scope';
import { EmailSender } from '../email/email-sender';
import { assertCurrentTexts, recordConsent } from '../legal/consent';
import { PRIVACY_POLICY_VERSION } from '../legal/privacy-policy';
import { TERMS_VERSION } from '../legal/terms';
import type { AcceptInvitationDto, ConfirmInvitationDto, InviteEmployeeDto } from './dto/invitation.dto';
import { invitationEmail } from './invitation-email';

const VALIDITY_DAYS = 7;
const TEMPORARY_PASSWORD_DAYS = 7;
/** Garde-fou contre l'envoi de courrier indésirable au nom de Jobely. */
export const MAX_EMAILS_PER_DAY = 50;

/** Acceptation depuis la page web : aucune session n'y est ouverte. */
export interface ConfirmationResponse {
  email: string;
  /** Affiché une seule fois ; absent si la personne avait déjà un compte. */
  temporaryPassword: string | null;
  expiresAt: string | null;
}
export interface InvitationResponse {
  email: string;
  delivery: 'email' | 'link';
  expiresAt: string;
  /** Uniquement pour « link », et une seule fois : le jeton n'est stocké que haché. */
  link?: string;
}
interface FoundInvitation { email: string; first_name: string; company_name: string; expires_at: Date; user_id: string | null; password_pending: boolean }

@Injectable()
export class InvitationsService {
  private readonly logger = new Logger(InvitationsService.name);

  constructor(
    private readonly db: DbService,
    private readonly auth: AuthService,
    private readonly tokens: TokenService,
    private readonly mailer: EmailSender,
    @Inject(APP_ENV) private readonly env: AppEnv,
  ) {}

  /** Invite un collaborateur, ou renouvelle son invitation (la précédente est annulée). */
  async invite(ctx: RequestContext, employeeId: string, dto: InviteEmployeeDto, meta: ClientMeta): Promise<InvitationResponse> {
    if (!this.env.invitationUrl) throw apiError.notConfigured('invitation_not_configured');
    if (dto.delivery === 'email' && !this.mailer.configured) throw apiError.notConfigured('email_not_configured');

    const { token, hash } = this.tokens.newRefreshToken(); // jeton opaque de 256 bits
    const created = await this.db.withContext(ctx, async (trx) => {
      const employee = await lockEmployeeInScope(trx, ctx, employeeId, 'employees.create', meta);
      if (!employee) return null;
      if (employee.status === 'archived') throw apiError.employeeArchived();
      if (dto.delivery === 'email') await this.assertVerifiedSender(trx, ctx);
      let email = dto.email ?? employee.work_email;
      if (employee.membership_id) {
        // Déjà membre : seulement s'il n'a jamais choisi son mot de passe, et à l'adresse de son compte.
        const pending = await sql<{ email: string | null }>`select platform.member_awaiting_password(${employee.membership_id}) as email`.execute(trx);
        email = pending.rows[0].email;
        if (!email) throw apiError.alreadyMember();
      }
      if (!email) throw apiError.invalidField('email', 'isNotEmpty');

      const checks = await sql<{ taken: boolean; sent: number; company_name: string }>`
        select exists (select 1 from hr.employee o where o.work_email = ${email} and platform.current_member(o.membership_id) is not null and o.id <> ${employeeId}) as taken,
               (select count(*)::int from platform.invitation i
                 where i.delivery = 'email' and i.created_at > now() - interval '24 hours') as sent,
               (select c.display_name from platform.company c where c.id = ${ctx.companyId}) as company_name`.execute(trx);
      const { taken, sent, company_name: companyName } = checks.rows[0];
      if (taken) throw apiError.emailUnavailable();
      if (dto.delivery === 'email' && sent >= MAX_EMAILS_PER_DAY) throw apiError.rateLimited();

      const previous = await sql`
        update platform.invitation set revoked_at = now()
        where accepted_at is null and revoked_at is null
          and (employee_id = ${employeeId} or (email = ${email} and expires_at <= now()))`.execute(trx);
      const { rows } = await sql<{ id: string; expires_at: Date }>`
        insert into platform.invitation (company_id, email, employee_id, token_hash, invited_by_membership_id, expires_at, delivery)
        values (${ctx.companyId}, ${email}, ${employeeId}, ${hash}, ${ctx.membershipId},
                now() + make_interval(days => ${VALIDITY_DAYS}), ${dto.delivery})
        returning id, expires_at`.execute(trx);
      await sql`update hr.employee
                   set status = case when status = 'active' and platform.current_member(membership_id) is null then 'pending' else status end,
                       work_email = coalesce(work_email, ${email})
                 where id = ${employeeId}`.execute(trx);
      await writeAudit(trx, ctx, {
        action: 'invitation.created', resourceType: 'employee', resourceId: employeeId, ip: meta.ip, userAgent: meta.userAgent,
        details: { delivery: dto.delivery, renewed: Number(previous.numAffectedRows ?? 0) > 0 },
      });
      return { id: rows[0].id, email, expiresAt: rows[0].expires_at.toISOString(), firstName: employee.first_name, companyName };
    }).catch((e) => { throw mapPgError(e); });
    if (!created) throw apiError.employeeNotFound();

    const link = this.buildLink(token);
    const response = { email: created.email, delivery: dto.delivery, expiresAt: created.expiresAt };
    if (dto.delivery === 'link') return { ...response, link };

    // Envoi hors transaction : aucun verrou n'est gardé pendant l'appel au prestataire.
    try {
      await this.mailer.send({
        to: { email: created.email, name: created.firstName },
        ...invitationEmail({ firstName: created.firstName, companyName: created.companyName, link, days: VALIDITY_DAYS }),
      });
    } catch {
      await this.cancelUndelivered(ctx, employeeId, created.id);
      throw apiError.emailDeliveryFailed();
    }
    return response;
  }

  /** Annule l'invitation en cours ; la fiche redevient « active », sans compte. */
  async revoke(ctx: RequestContext, employeeId: string, meta: ClientMeta): Promise<void> {
    const found = await this.db.withContext(ctx, async (trx) => {
      const employee = await lockEmployeeInScope(trx, ctx, employeeId, 'employees.create', meta);
      if (!employee) return false;
      const { rows } = await sql`
        update platform.invitation set revoked_at = now()
        where employee_id = ${employeeId} and accepted_at is null and revoked_at is null returning id`.execute(trx);
      if (rows.length === 0) throw apiError.invitationInvalid();
      await this.reactivate(trx, employeeId);
      await writeAudit(trx, ctx, { action: 'invitation.revoked', resourceType: 'employee', resourceId: employeeId, ip: meta.ip, userAgent: meta.userAgent });
      return true;
    });
    if (!found) throw apiError.employeeNotFound();
  }

  async preview(token: string) {
    const i = await this.find(token);
    return {
      companyName: i.company_name, firstName: i.first_name, email: i.email,
      expiresAt: i.expires_at.toISOString(), accountExists: i.user_id !== null,
      passwordPending: i.password_pending, // déjà acceptée : un nouveau mot de passe provisoire peut être demandé
      privacyPolicyVersion: PRIVACY_POLICY_VERSION, termsVersion: TERMS_VERSION, // à renvoyer à l'acceptation
      apps: { ios: this.env.appStoreUrl ?? null, android: this.env.playStoreUrl ?? null }, // null : pas encore publiée
    };
  }

  /** Accepte l'invitation et ouvre la session. Un compte existant doit prouver son mot de passe actuel. */
  async accept(dto: AcceptInvitationDto, meta: ClientMeta): Promise<SessionResponse> {
    const invitation = await this.find(dto.token);
    assertCurrentTexts(dto);
    let userId: string | null = null;
    let secondFactor = false;
    let passwordHash: string | null = null;
    if (invitation.user_id) {
      userId = await this.existingAccount(invitation, dto.password, meta);
      secondFactor = await this.auth.assertSecondFactor(userId, dto.code, meta);
    } else {
      if (!isStrongPassword(dto.password)) throw apiError.invalidField('password', 'isStrongPassword');
      passwordHash = await argon2.hash(dto.password, { type: argon2.argon2id });
    }

    const r = await this.join(this.tokens.hashRefreshToken(dto.token), userId, passwordHash);
    return this.auth.openSession(r.o_user_id, r.o_company_id, r.o_membership_id, r.o_company_name, meta, secondFactor);
  }

  /**
   * Accepte depuis la page web, sans ouvrir de session. Nouveau compte : mot de passe provisoire, aléatoire
   * et propre à cette personne, à changer à la première connexion. Compte existant : son mot de passe actuel.
   */
  async confirm(dto: ConfirmInvitationDto, meta: ClientMeta): Promise<ConfirmationResponse> {
    const invitation = await this.find(dto.token);
    assertCurrentTexts(dto);
    const tokenHash = this.tokens.hashRefreshToken(dto.token);

    if (invitation.user_id && !invitation.password_pending) {
      if (!dto.password) throw apiError.invalidField('password', 'isNotEmpty');
      const userId = await this.existingAccount(invitation, dto.password, meta);
      await this.join(tokenHash, userId, null);
      return { email: invitation.email, temporaryPassword: null, expiresAt: null };
    }

    const password = temporaryPassword();
    const hash = await argon2.hash(password, { type: argon2.argon2id });
    const accepted = await this.db.kysely.transaction().execute(async (trx) => {
      const { rows: [r] } = await sql<{ o_email: string; o_expires_at: Date; o_user_id: string; o_company_id: string }>`
        select * from platform.accept_invitation_temporary(${tokenHash}, ${hash}, ${PRIVACY_POLICY_VERSION}, ${TEMPORARY_PASSWORD_DAYS}::int)`.execute(trx);
      await recordConsent(trx, r.o_company_id, r.o_user_id);
      return r;
    }).catch((e) => { throw mapPgError(e); });
    return { email: accepted.o_email, temporaryPassword: password, expiresAt: accepted.o_expires_at.toISOString() };
  }

  // ------------------------------------------------------------------ interne
  /** Donne l'accès et garde l'accord, ensemble ou pas du tout. */
  private join(tokenHash: Buffer, userId: string | null, passwordHash: string | null) {
    return this.db.kysely.transaction().execute(async (trx) => {
      const { rows: [r] } = await sql<{ o_user_id: string; o_company_id: string; o_membership_id: string; o_company_name: string }>`
        select * from platform.accept_invitation(${tokenHash}, ${userId}::uuid, ${passwordHash}::text, ${PRIVACY_POLICY_VERSION}::text)`.execute(trx);
      await recordConsent(trx, r.o_company_id, r.o_user_id);
      return r;
    }).catch((e) => { throw mapPgError(e); });
  }

  /**
   * Un compte encore protégé par un mot de passe provisoire ne peut rejoindre aucune autre entreprise :
   * celle qui l'a créé peut encore renouveler ce mot de passe.
   */
  private async existingAccount(invitation: FoundInvitation, password: string, meta: ClientMeta): Promise<string> {
    if (invitation.password_pending) throw apiError.invitationInvalid();
    const account = await this.auth.verifyCredentials(invitation.email, password, meta);
    if (account.temporaryPassword) throw apiError.passwordChangeRequired();
    return account.id;
  }

  private async cancelUndelivered(ctx: RequestContext, employeeId: string, invitationId: string): Promise<void> {
    try {
      await this.db.withContext(ctx, async (trx) => {
        await sql`select 1 from hr.employee where id = ${employeeId} for update`.execute(trx);
        const { rows } = await sql`
          update platform.invitation set revoked_at = now()
          where id = ${invitationId} and accepted_at is null and revoked_at is null returning id`.execute(trx);
        if (rows.length === 0) return; // déjà renouvelée ou annulée entre-temps
        await this.reactivate(trx, employeeId);
        await writeAudit(trx, ctx, { action: 'invitation.email_failed', outcome: 'failure', resourceType: 'employee', resourceId: employeeId });
      });
    } catch (e) {
      this.logger.error(`Invitation non envoyée et non annulée (${(e as Error).name})`);
    }
  }

  /** Jobely n'écrit à des tiers qu'au nom de quelqu'un dont l'adresse est prouvée. */
  private async assertVerifiedSender(trx: Trx, ctx: RequestContext): Promise<void> {
    const { rows } = await sql`select 1 from platform.user_account where id = ${ctx.userId} and email_verified_at is not null`.execute(trx);
    if (rows.length === 0) throw apiError.emailNotVerified();
  }

  private async reactivate(trx: Trx, employeeId: string): Promise<void> {
    await sql`update hr.employee set status = 'active' where id = ${employeeId} and status = 'pending'`.execute(trx);
  }

  private async find(token: string): Promise<FoundInvitation> {
    const { rows } = await sql<FoundInvitation>`
      select * from platform.find_invitation_by_token_hash(${this.tokens.hashRefreshToken(token)})`.execute(this.db.kysely);
    if (!rows[0]) throw apiError.invitationInvalid();
    return rows[0];
  }

  /** Jeton placé dans le fragment (#) : il n'est jamais transmis au serveur web ni écrit dans ses journaux. */
  private buildLink(token: string): string {
    const url = new URL(this.env.invitationUrl!);
    url.hash = `token=${token}`;
    return url.toString();
  }
}
