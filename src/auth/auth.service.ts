import { BadRequestException, Inject, Injectable, OnModuleInit, UnauthorizedException } from '@nestjs/common';
import * as argon2 from 'argon2';
import { randomUUID } from 'crypto';
import { sql } from 'kysely';
import { writeAudit } from '../audit/audit';
import { apiError } from '../common/api-error';
import { APP_ENV } from '../config/config.module';
import type { AppEnv } from '../config/env';
import { DbService, OWN_ACCOUNT, Trx } from '../database/db.service';
import type { RequestContext } from '../database/request-context';
import { assertCurrentTexts, recordConsent } from '../legal/consent';
import { closeOtherSessions, lockAccount } from './close-sessions';
import { ChangePasswordDto, LoginDto, RefreshDto, RegisterCompanyDto } from './dto/auth.dto';
import { countFailure, recordLogin } from './login-failures';
import { MfaService } from './mfa.service';
import { TokenService } from './token.service';

/** Deux appels plus rapprochés que cela viennent du même appareil. */
const SIMULTANEOUS_SECONDS = 30;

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

/** Mot de passe juste : renvoyer la même demande avec `code`. */
export interface MfaRequiredResponse { status: 'mfa_required' }

interface CompanyRow { company_id: string; membership_id: string; display_name: string }

@Injectable()
export class AuthService implements OnModuleInit {
  private dummyHash = '';

  constructor(
    private readonly db: DbService,
    private readonly tokens: TokenService,
    private readonly mfa: MfaService,
    @Inject(APP_ENV) private readonly env: AppEnv,
  ) {}

  /** Hachage factice : même coût de calcul pour un e-mail inconnu (anti-énumération). */
  async onModuleInit(): Promise<void> {
    this.dummyHash = await argon2.hash(randomUUID(), { type: argon2.argon2id });
  }

  // ---------------------------------------------------------------- inscription
  async registerCompany(dto: RegisterCompanyDto, meta: ClientMeta): Promise<SessionResponse> {
    this.assertTimezone(dto.timezone);
    assertCurrentTexts(dto);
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
      await recordConsent(trx, r.o_company_id, r.o_user_id);
      return r;
    });

    return this.openSession(row.o_user_id, row.o_company_id, row.o_membership_id, dto.displayName, meta);
  }

  /** Ouvre une session pour une identité déjà vérifiée (inscription, invitation acceptée). */
  openSession(userId: string, companyId: string, membershipId: string, companyName: string, meta: ClientMeta, mfaVerified = false): Promise<SessionResponse> {
    return this.db.withUser(userId, (trx) => this.issueSession(trx, userId, companyId, membershipId, companyName, meta, { mfaVerifiedAt: mfaVerified ? new Date() : null }));
  }

  /** Compte protégé dont le mot de passe vient d'être vérifié hors connexion (invitation). Vrai : un code a été donné. */
  async assertSecondFactor(userId: string, code: string | undefined, meta: ClientMeta): Promise<boolean> {
    const result = await this.db.withUser(userId, async (trx) => {
      if (!(await this.mfa.isActive(trx, userId))) return 'none';
      if (!code) return 'missing';
      return (await this.mfa.attempt(trx, userId, code, meta)) ? 'ok' : 'invalid';
    });
    if (result === 'missing') throw apiError.mfaCodeRequired();
    if (result === 'invalid') throw apiError.codeInvalid();
    return result === 'ok';
  }

  // ------------------------------------------------------------------ connexion
  /** Vérifie e-mail et mot de passe, avec verrouillage après échecs ; renvoie le compte actif. */
  async verifyCredentials(email: string, password: string, meta: ClientMeta): Promise<{ id: string; temporaryPassword: boolean }> {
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
      if (user) await this.db.withAuthFlow((trx) => countFailure(trx, user.id, 'password_failed', meta));
      throw apiError.invalidCredentials();
    }
    await this.assertStillOpen(user.id, user.password_hash!);
    if (user.status !== 'active') throw apiError.accountNotActive();
    const temporaryUntil = user.temporary_password_expires_at;
    if (temporaryUntil && temporaryUntil <= new Date()) throw apiError.temporaryPasswordExpired();
    return { id: user.id, temporaryPassword: temporaryUntil !== null };
  }

  /**
   * Le compte est relu après la vérification, qui est longue : des essais simultanés ont pu le verrouiller, ou le mot de passe changer.
   * Sans cela, un essai lancé avec cent autres serait accepté malgré la limite d'échecs.
   */
  private async assertStillOpen(userId: string, verifiedHash: string): Promise<void> {
    const { rows: [now] } = await this.db.withAuthFlow((trx) => sql<{ locked: boolean; same: boolean }>`
      select coalesce(locked_until > now(), false) as locked, password_hash = ${verifiedHash} as same
      from platform.user_account where id = ${userId} for no key update`.execute(trx));
    if (now?.locked) throw apiError.rateLimited();
    if (!now?.same) throw apiError.invalidCredentials();
  }

  /** Mot de passe, puis code si le compte est protégé, puis entreprise s'il y en a plusieurs. Chaque étape renvoie la demande complétée. */
  async login(dto: LoginDto, meta: ClientMeta): Promise<SessionResponse | CompanySelectionResponse | MfaRequiredResponse> {
    const { id: userId } = await this.verifyCredentials(dto.email, dto.password, meta);

    const result = await this.db.withUser(userId, async (trx) => {
      const mfa = await this.mfa.isActive(trx, userId);
      if (mfa && !dto.code) return { status: 'mfa_required' as const };

      const { rows } = await sql<CompanyRow>`select * from platform.list_user_companies(${userId})`.execute(trx);
      const chosen = dto.companyId ? rows.find((c) => c.company_id === dto.companyId) : rows.length === 1 ? rows[0] : undefined;
      // Le code ne sert qu'une fois : il n'est consommé qu'à l'ouverture de la session, et rien n'est dit avant qu'il soit juste.
      if (mfa && !(await this.mfa.attempt(trx, userId, dto.code!, meta, chosen !== undefined))) return null;
      if (!chosen) {
        if (dto.companyId || rows.length === 0) throw apiError.noCompany();
        return {
          status: 'company_selection_required' as const,
          companies: rows.map((c) => ({ companyId: c.company_id, displayName: c.display_name })),
        };
      }

      await trx.updateTable('platform.user_account')
        .set({ failed_login_count: 0, locked_until: null, last_login_at: new Date() })
        .where('id', '=', userId).execute();
      return this.issueSession(trx, userId, chosen.company_id, chosen.membership_id, chosen.display_name, meta, { mfaVerifiedAt: mfa ? new Date() : null });
    });
    if (!result) throw apiError.codeInvalid();
    return result;
  }

  /** Remplace le mot de passe et ferme les autres sessions. Un mot de passe provisoire n'a pas à être ressaisi. */
  async changePassword(ctx: RequestContext, dto: ChangePasswordDto, meta: ClientMeta): Promise<void> {
    const access = { ...OWN_ACCOUNT, allowTemporaryPassword: true };
    const user = await this.db.withContext(ctx, (trx) =>
      trx.selectFrom('platform.user_account').select(['email', 'password_hash', 'temporary_password_expires_at'])
        .where('id', '=', ctx.userId).executeTakeFirstOrThrow(), access);

    if (!user.temporary_password_expires_at) {
      if (!dto.currentPassword) throw apiError.invalidField('currentPassword', 'isNotEmpty');
      // Même compteur d'échecs qu'à la connexion : une session volée ne permet pas d'essayer des mots de passe.
      await this.verifyCredentials(user.email, dto.currentPassword, meta).catch((e) => {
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
      await closeOtherSessions(trx, ctx, 'password_changed');
      await writeAudit(trx, ctx, {
        action: 'account.credentials_changed', resourceType: 'user_account', resourceId: ctx.userId, ip: meta.ip, userAgent: meta.userAgent,
        details: { first: user.temporary_password_expires_at !== null },
      });
    }, access);
  }

  /** Redonne son mot de passe avant une action sensible (voir recent-password.ts). Compte comme un essai de connexion. */
  async confirmPassword(ctx: RequestContext, password: string, meta: ClientMeta): Promise<void> {
    const user = await this.db.withContext(ctx, (trx) =>
      trx.selectFrom('platform.user_account').select('email').where('id', '=', ctx.userId).executeTakeFirstOrThrow(), OWN_ACCOUNT);
    await this.verifyCredentials(user.email, password, meta).catch((e) => {
      throw e instanceof UnauthorizedException ? apiError.currentPasswordInvalid() : e;
    });
    await this.db.withContext(ctx, async (trx) => {
      await sql`update platform.device_session set password_confirmed_at = now() where id = ${ctx.sessionId}`.execute(trx);
      await sql`update platform.user_account set failed_login_count = 0, locked_until = null where id = ${ctx.userId}`.execute(trx);
    }, OWN_ACCOUNT);
  }

  // -------------------------------------------------------------------- refresh
  /**
   * Rotation. Un jeton déjà renouvelé est encore accepté si la réponse s'est perdue ou si deux appels étaient simultanés ;
   * sinon c'est une copie, et toutes les sessions de l'appareil sont fermées (règle dans platform.consume_refresh).
   */
  async refresh(dto: RefreshDto, meta: ClientMeta): Promise<SessionResponse> {
    const session = await this.db.kysely.transaction().execute(async (trx) => {
      const { rows: [r] } = await sql<{
        o_result: 'ok' | 'reused' | 'invalid'; o_id: string; o_user_id: string; o_company_id: string; o_membership_id: string;
        o_family: string; o_mfa_verified_at: Date | null;
      }>`select * from platform.consume_refresh(${this.tokens.hashRefreshToken(dto.refreshToken)}, make_interval(secs => ${SIMULTANEOUS_SECONDS}))`.execute(trx);
      if (r.o_result === 'reused') return null; // la fermeture doit être enregistrée : pas d'erreur dans la transaction
      if (r.o_result === 'invalid') throw apiError.invalidRefreshToken();

      await sql`select set_config('app.current_user', ${r.o_user_id}, true)`.execute(trx);
      const { rows } = await sql<CompanyRow>`select * from platform.list_user_companies(${r.o_user_id})`.execute(trx);
      const company = rows.find((c) => c.membership_id === r.o_membership_id && c.company_id === r.o_company_id);
      if (!company) throw apiError.invalidRefreshToken(); // appartenance ou entreprise désactivée

      return this.issueSession(trx, r.o_user_id, r.o_company_id, r.o_membership_id, company.display_name, meta,
        { previous: { id: r.o_id, family: r.o_family }, mfaVerifiedAt: r.o_mfa_verified_at });
    });
    if (!session) throw apiError.refreshReuse();
    return session;
  }

  // ------------------------------------------------------------------- logout
  async logout(ctx: RequestContext): Promise<void> {
    await this.db.withContext(ctx, async (trx) => {
      await lockAccount(trx, ctx);
      await sql`select platform.revoke_session_family(token_family, 'logout') from platform.device_session where id = ${ctx.sessionId}`.execute(trx);
    }, { ...OWN_ACCOUNT, allowTemporaryPassword: true });
  }

  // ------------------------------------------------------------------ interne
  private async issueSession(
    trx: Trx, userId: string, companyId: string, membershipId: string, companyName: string,
    meta: ClientMeta, opts: { previous?: { id: string; family: string }; mfaVerifiedAt?: Date | null } = {},
  ): Promise<SessionResponse> {
    const family = opts.previous?.family ?? randomUUID();
    const refresh = this.tokens.newRefreshToken();
    const expires = new Date(Date.now() + this.env.refreshTokenTtlDays * 86_400_000);
    const session = await trx.insertInto('platform.device_session').values({
      user_id: userId,
      company_id: companyId,
      membership_id: membershipId,
      token_family: family,
      rotated_from: opts.previous?.id ?? null,
      refresh_token_hash: refresh.hash,
      device_label: meta.deviceLabel?.slice(0, 100) ?? null,
      user_agent: meta.userAgent?.slice(0, 300) ?? null,
      ip_address: meta.ip ?? null,
      mfa_verified_at: opts.mfaVerifiedAt ?? null,
      expires_at: expires,
      revoked_at: null,
      revoked_reason: null,
    }).returning('id').executeTakeFirstOrThrow();
    if (!opts.previous) await recordLogin(trx, userId, 'login', meta, { companyId, family });

    const accessToken = this.tokens.signAccess({ userId, companyId, membershipId, sessionId: session.id });
    return {
      status: 'authenticated', tokenType: 'Bearer', accessToken, refreshToken: refresh.token,
      expiresIn: this.tokens.accessTtlSeconds, company: { id: companyId, displayName: companyName },
    };
  }

  private assertTimezone(tz: string): void {
    try {
      new Intl.DateTimeFormat('en', { timeZone: tz });
    } catch {
      throw new BadRequestException({ code: 'validation_error', message: 'Fuseau horaire invalide.', fields: [{ field: 'timezone', rules: ['isTimezone'] }] });
    }
  }
}
