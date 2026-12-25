import { BadRequestException, Inject, Injectable, OnModuleInit, UnauthorizedException } from '@nestjs/common';
import * as argon2 from 'argon2';
import { randomUUID } from 'crypto';
import { sql } from 'kysely';
import { writeAudit } from '../audit/audit';
import { apiError } from '../common/api-error';
import { APP_ENV } from '../config/config.module';
import type { AppEnv } from '../config/env';
import { DbService, Trx } from '../database/db.service';
import type { RequestContext } from '../database/request-context';
import { ChangePasswordDto, LoginDto, RefreshDto, RegisterCompanyDto } from './dto/auth.dto';
import { TokenService } from './token.service';

export interface ClientMeta { ip?: string; userAgent?: string; deviceLabel?: string }

export interface SessionResponse {
  status: 'authenticated';
  tokenType: 'Bearer';
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
  company: { id: string; displayName: string };
}
export interface CompanySelectionResponse {
  status: 'company_selection_required';
  companies: { companyId: string; displayName: string }[];
}

interface CompanyRow { company_id: string; membership_id: string; display_name: string }

const MAX_FAILED_LOGINS = 5;
const LOCK_MINUTES = 15;

@Injectable()
export class AuthService implements OnModuleInit {
  private dummyHash = '';

  constructor(
    private readonly db: DbService,
    private readonly tokens: TokenService,
    @Inject(APP_ENV) private readonly env: AppEnv,
  ) {}

  /** Hachage factice : même coût de calcul pour un e-mail inconnu (anti-énumération). */
  async onModuleInit(): Promise<void> {
    this.dummyHash = await argon2.hash(randomUUID(), { type: argon2.argon2id });
  }

  // ---------------------------------------------------------------- inscription
  async registerCompany(dto: RegisterCompanyDto, meta: ClientMeta): Promise<SessionResponse> {
    this.assertTimezone(dto.timezone);
    const hash = await argon2.hash(dto.password, { type: argon2.argon2id });

    const row = await this.db.withAuthFlow(async (trx) => {
      const existing = await trx.selectFrom('platform.user_account').select('id').where('email', '=', dto.email).executeTakeFirst();
      if (existing) throw apiError.emailUnavailable();

      const res = await sql<{ o_company_id: string; o_user_id: string; o_membership_id: string }>`
        select o.* from billing.settings s join billing.plan p on p.id = s.trial_plan_id,
        lateral platform.provision_company(
          ${dto.legalName}, ${dto.displayName}, ${dto.countryCode}, ${dto.currency},
          ${dto.timezone}, ${dto.email}, ${hash}, ${dto.ownerFirstName}, ${dto.ownerLastName},
          p.code, s.trial_days) o`.execute(trx);
      const r = res.rows[0];
      // provision_company remet app.auth_flow à « off » en sortant : on le réactive pour la vérification.
      await sql`select set_config('app.auth_flow', 'on', true)`.execute(trx);

      // Garde contre une course : le compte doit bien être celui que nous venons de créer.
      const u = await trx.selectFrom('platform.user_account').select('password_hash').where('id', '=', r.o_user_id).executeTakeFirstOrThrow();
      if (u.password_hash !== hash) throw apiError.emailUnavailable();
      return r;
    });

    return this.openSession(row.o_user_id, row.o_company_id, row.o_membership_id, dto.displayName, meta);
  }

  /** Ouvre une session pour une identité déjà vérifiée (inscription, invitation acceptée). */
  openSession(userId: string, companyId: string, membershipId: string, companyName: string, meta: ClientMeta): Promise<SessionResponse> {
    return this.db.withUser(userId, (trx) => this.issueSession(trx, userId, companyId, membershipId, companyName, meta));
  }

  // ------------------------------------------------------------------ connexion
  /** Vérifie e-mail et mot de passe, avec verrouillage après échecs ; renvoie le compte actif. */
  async verifyCredentials(email: string, password: string): Promise<{ id: string; temporaryPassword: boolean }> {
    const user = await this.db.withAuthFlow((trx) =>
      trx.selectFrom('platform.user_account')
        .select(['id', 'password_hash', 'status', 'locked_until', 'temporary_password_expires_at'])
        .where('email', '=', email).executeTakeFirst(),
    );

    if (user?.locked_until && user.locked_until > new Date()) throw apiError.rateLimited();

    let valid = false;
    if (user?.password_hash) {
      valid = await argon2.verify(user.password_hash, password).catch(() => false);
    } else {
      await argon2.verify(this.dummyHash, password).catch(() => false);
    }
    if (!user || !valid) {
      if (user) await this.registerFailure(user.id);
      throw apiError.invalidCredentials();
    }
    if (user.status !== 'active') throw apiError.accountNotActive();
    const temporaryUntil = user.temporary_password_expires_at;
    if (temporaryUntil && temporaryUntil <= new Date()) throw apiError.temporaryPasswordExpired();
    return { id: user.id, temporaryPassword: temporaryUntil !== null };
  }

  async login(dto: LoginDto, meta: ClientMeta): Promise<SessionResponse | CompanySelectionResponse> {
    const { id: userId } = await this.verifyCredentials(dto.email, dto.password);

    return this.db.withUser(userId, async (trx) => {
      const { rows } = await sql<CompanyRow>`select * from platform.list_user_companies(${userId})`.execute(trx);
      if (rows.length === 0) throw apiError.noCompany();

      let chosen: CompanyRow | undefined;
      if (dto.companyId) {
        chosen = rows.find((c) => c.company_id === dto.companyId);
        if (!chosen) throw apiError.noCompany();
      } else if (rows.length === 1) {
        chosen = rows[0];
      } else {
        return {
          status: 'company_selection_required' as const,
          companies: rows.map((c) => ({ companyId: c.company_id, displayName: c.display_name })),
        };
      }

      await trx.updateTable('platform.user_account')
        .set({ failed_login_count: 0, locked_until: null, last_login_at: new Date() })
        .where('id', '=', userId).execute();
      return this.issueSession(trx, userId, chosen.company_id, chosen.membership_id, chosen.display_name, meta);
    });
  }

  /** Remplace le mot de passe et ferme les autres sessions. Un mot de passe provisoire n'a pas à être ressaisi. */
  async changePassword(ctx: RequestContext, dto: ChangePasswordDto, meta: ClientMeta): Promise<void> {
    const access = { allowInactiveSubscription: true, allowTemporaryPassword: true };
    const user = await this.db.withContext(ctx, (trx) =>
      trx.selectFrom('platform.user_account').select(['email', 'password_hash', 'temporary_password_expires_at'])
        .where('id', '=', ctx.userId).executeTakeFirstOrThrow(), access);

    if (!user.temporary_password_expires_at) {
      if (!dto.currentPassword) throw apiError.invalidField('currentPassword', 'isNotEmpty');
      // Même compteur d'échecs qu'à la connexion : une session volée ne permet pas d'essayer des mots de passe.
      await this.verifyCredentials(user.email, dto.currentPassword).catch((e) => {
        throw e instanceof UnauthorizedException ? apiError.currentPasswordInvalid() : e;
      });
    }
    if (user.password_hash && await argon2.verify(user.password_hash, dto.newPassword)) throw apiError.invalidField('newPassword', 'isDifferent');

    const hash = await argon2.hash(dto.newPassword, { type: argon2.argon2id });
    await this.db.withContext(ctx, async (trx) => {
      const changed = await trx.updateTable('platform.user_account')
        .set({ password_hash: hash, temporary_password_expires_at: null, failed_login_count: 0, locked_until: null })
        .where('id', '=', ctx.userId).where('password_hash', '=', user.password_hash).returning('id').executeTakeFirst();
      if (!changed) throw apiError.sessionRevoked(); // course : mot de passe déjà changé ailleurs
      await trx.updateTable('platform.device_session')
        .set({ revoked_at: new Date(), revoked_reason: 'password_changed' })
        .where('user_id', '=', ctx.userId).where('id', '!=', ctx.sessionId).where('revoked_at', 'is', null).execute();
      await writeAudit(trx, ctx, {
        action: 'account.credentials_changed', resourceType: 'user_account', resourceId: ctx.userId, ip: meta.ip, userAgent: meta.userAgent,
        details: { first: user.temporary_password_expires_at !== null },
      });
    }, access);
  }

  /** Redonne son mot de passe avant une action sensible (voir recent-password.ts). Compte comme un essai de connexion. */
  async confirmPassword(ctx: RequestContext, password: string): Promise<void> {
    const user = await this.db.withContext(ctx, (trx) =>
      trx.selectFrom('platform.user_account').select('email').where('id', '=', ctx.userId).executeTakeFirstOrThrow());
    await this.verifyCredentials(user.email, password).catch((e) => {
      throw e instanceof UnauthorizedException ? apiError.currentPasswordInvalid() : e;
    });
    await this.db.withContext(ctx, async (trx) => {
      await sql`update platform.device_session set password_confirmed_at = now() where id = ${ctx.sessionId}`.execute(trx);
      await sql`update platform.user_account set failed_login_count = 0, locked_until = null where id = ${ctx.userId}`.execute(trx);
    });
  }

  // -------------------------------------------------------------------- refresh
  /** Rotation : l'ancien jeton est révoqué (« rotated ») ; sa réutilisation révoque toute la famille. */
  async refresh(dto: RefreshDto, meta: ClientMeta): Promise<SessionResponse> {
    const hash = this.tokens.hashRefreshToken(dto.refreshToken);
    const found = await this.db.kysely.transaction().execute(async (trx) => {
      const r = await sql<{
        id: string; user_id: string; company_id: string | null; membership_id: string | null; token_family: string;
        expires_at: Date; revoked_at: Date | null; revoked_reason: string | null;
      }>`select * from platform.find_session_by_refresh_hash(${hash})`.execute(trx);
      return r.rows[0];
    });
    if (!found || !found.company_id || !found.membership_id) throw apiError.invalidRefreshToken();

    if (found.revoked_at) {
      if (found.revoked_reason === 'rotated') {
        await sql`select platform.revoke_session_family(${found.token_family}, 'reuse_detected')`.execute(this.db.kysely);
        throw apiError.refreshReuse();
      }
      throw apiError.invalidRefreshToken();
    }
    if (found.expires_at <= new Date()) throw apiError.invalidRefreshToken();

    const companyId = found.company_id;
    const membershipId = found.membership_id;
    return this.db.withUser(found.user_id, async (trx) => {
      const revoked = await trx.updateTable('platform.device_session')
        .set({ revoked_at: new Date(), revoked_reason: 'rotated' })
        .where('id', '=', found.id).where('revoked_at', 'is', null)
        .returning('id').executeTakeFirst();
      if (!revoked) throw apiError.invalidRefreshToken(); // course : déjà consommé

      const { rows } = await sql<CompanyRow>`select * from platform.list_user_companies(${found.user_id})`.execute(trx);
      const company = rows.find((c) => c.membership_id === membershipId && c.company_id === companyId);
      if (!company) throw apiError.invalidRefreshToken(); // appartenance ou entreprise désactivée

      return this.issueSession(trx, found.user_id, companyId, membershipId, company.display_name, meta, found.token_family);
    });
  }

  // ------------------------------------------------------------------- logout
  async logout(ctx: RequestContext): Promise<void> {
    await this.db.withContext(ctx, (trx) =>
      trx.updateTable('platform.device_session')
        .set({ revoked_at: new Date(), revoked_reason: 'logout' })
        .where('id', '=', ctx.sessionId).where('revoked_at', 'is', null).execute(),
      { allowInactiveSubscription: true, allowTemporaryPassword: true },
    );
  }

  // ------------------------------------------------------------------ interne
  private async issueSession(
    trx: Trx, userId: string, companyId: string, membershipId: string, companyName: string,
    meta: ClientMeta, family?: string,
  ): Promise<SessionResponse> {
    const refresh = this.tokens.newRefreshToken();
    const expires = new Date(Date.now() + this.env.refreshTokenTtlDays * 86_400_000);
    const session = await trx.insertInto('platform.device_session').values({
      user_id: userId,
      company_id: companyId,
      membership_id: membershipId,
      token_family: family ?? randomUUID(),
      refresh_token_hash: refresh.hash,
      device_label: meta.deviceLabel?.slice(0, 100) ?? null,
      user_agent: meta.userAgent?.slice(0, 300) ?? null,
      ip_address: meta.ip ?? null,
      expires_at: expires,
      revoked_at: null,
      revoked_reason: null,
    }).returning('id').executeTakeFirstOrThrow();

    const accessToken = this.tokens.signAccess({ userId, companyId, membershipId, sessionId: session.id });
    return {
      status: 'authenticated', tokenType: 'Bearer', accessToken, refreshToken: refresh.token,
      expiresIn: this.tokens.accessTtlSeconds, company: { id: companyId, displayName: companyName },
    };
  }

  private async registerFailure(userId: string): Promise<void> {
    await this.db.withAuthFlow((trx) =>
      sql`update platform.user_account
             set failed_login_count = failed_login_count + 1,
                 locked_until = case when failed_login_count + 1 >= ${MAX_FAILED_LOGINS}
                                     then now() + make_interval(mins => ${LOCK_MINUTES})
                                     else locked_until end
           where id = ${userId}`.execute(trx),
    );
  }

  private assertTimezone(tz: string): void {
    try {
      new Intl.DateTimeFormat('en', { timeZone: tz });
    } catch {
      throw new BadRequestException({ code: 'validation_error', message: 'Fuseau horaire invalide.', fields: [{ field: 'timezone', rules: ['isTimezone'] }] });
    }
  }
}
