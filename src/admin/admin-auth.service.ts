import { Inject, Injectable, OnModuleInit } from '@nestjs/common';
import * as argon2 from 'argon2';
import { createHash, randomBytes, randomUUID } from 'crypto';
import { sql } from 'kysely';
import { apiError } from '../common/api-error';
import { open } from '../common/secret-box';
import { matchTotp } from '../common/totp';
import { APP_ENV } from '../config/config.module';
import type { AppEnv } from '../config/env';
import { DbService, Trx } from '../database/db.service';
import { type AdminRight, type AdminRole, rightsOf } from './admin-rights';
import type { AdminLoginDto } from './dto/admin.dto';

/** Identité d'un administrateur de la plateforme, sans lien avec un compte client. */
export interface AdminContext { adminId: string; sessionId: string; ip?: string; userAgent?: string }
/** Relue à chaque requête par AdminGuard. */
export interface AdminIdentity extends AdminContext { email: string; role: AdminRole; expiresAt: Date }

const SESSION_HOURS = 8;
const MAX_FAILED_LOGINS = 5;
const LOCK_MINUTES = 15;

interface AdminRow { id: string; password_hash: string; totp_secret_enc: Buffer; status: string; locked: boolean }

/** Journalise une action d'administration (événement « plateforme », sans entreprise). */
export async function writeAdminAudit(
  trx: Trx, admin: AdminContext, action: string, resource: { type: string; id?: string }, details: Record<string, string | number | boolean | null> = {},
): Promise<void> {
  await sql`insert into audit.audit_log (actor_user_id, action, resource_type, resource_id, ip_address, user_agent, details)
            values (${admin.adminId}, ${action}, ${resource.type}, ${resource.id ?? null}, ${admin.ip ?? null},
                    ${admin.userAgent?.slice(0, 300) ?? null}, ${JSON.stringify(details)}::jsonb)`.execute(trx);
}

@Injectable()
export class AdminAuthService implements OnModuleInit {
  private dummyHash = '';

  constructor(private readonly db: DbService, @Inject(APP_ENV) private readonly env: AppEnv) {}

  async onModuleInit(): Promise<void> {
    this.dummyHash = await argon2.hash(randomUUID(), { type: argon2.argon2id });
  }

  /** Mot de passe ET code TOTP. Toute erreur donne la même réponse, sans dire lequel est faux. */
  async login(dto: AdminLoginDto, meta: { ip?: string; userAgent?: string }) {
    const key = this.requireKey();
    const admin = await this.db.withAdmin(async (trx) => (await sql<AdminRow>`
      select id, password_hash, totp_secret_enc, status, coalesce(locked_until > now(), false) as locked
      from platform.admin_account where email = ${dto.email}`.execute(trx)).rows[0]);
    if (admin?.locked) throw apiError.rateLimited();

    const passwordOk = await argon2.verify(admin?.password_hash ?? this.dummyHash, dto.password).catch(() => false);
    const step = admin && passwordOk ? matchTotp(open(key, admin.totp_secret_enc, `admin-totp:${dto.email}`), dto.code) : null;
    if (!admin || step === null || admin.status !== 'active') {
      if (admin) await this.registerFailure(admin.id, meta);
      throw apiError.invalidCredentials();
    }

    const token = randomBytes(32).toString('base64url');
    const session = await this.db.withAdmin(async (trx) => {
      // Consommation atomique du code : un code déjà utilisé (ou plus ancien) est refusé,
      // de même qu'un compte verrouillé entre-temps par des essais simultanés.
      const used = await sql`
        update platform.admin_account set last_totp_step = ${step}, failed_login_count = 0, locked_until = null, last_login_at = now()
        where id = ${admin.id} and status = 'active' and last_totp_step < ${step}
          and coalesce(locked_until <= now(), true) returning id`.execute(trx);
      if (used.rows.length === 0) return null;
      const { rows } = await sql<{ id: string; expires_at: Date }>`
        insert into platform.admin_session (admin_id, token_hash, ip_address, user_agent, expires_at)
        values (${admin.id}, ${hashToken(token)}, ${meta.ip ?? null}, ${meta.userAgent?.slice(0, 300) ?? null},
                now() + make_interval(hours => ${SESSION_HOURS})) returning id, expires_at`.execute(trx);
      await writeAdminAudit(trx, { adminId: admin.id, sessionId: rows[0].id, ...meta }, 'admin.login', { type: 'admin_account', id: admin.id });
      return rows[0];
    });
    if (!session) {
      await this.registerFailure(admin.id, meta);
      throw apiError.invalidCredentials();
    }
    return { tokenType: 'Bearer', accessToken: token, expiresAt: session.expires_at.toISOString() };
  }

  /** Vérifie la session à chaque requête : une désactivation ou une déconnexion agit immédiatement. */
  async verify(token: string): Promise<AdminIdentity> {
    this.requireKey();
    const row = await this.db.withAdmin(async (trx) => (await sql<AdminIdentity>`
      select a.id as "adminId", s.id as "sessionId", a.email::text as email, a.role, s.expires_at as "expiresAt"
      from platform.admin_session s join platform.admin_account a on a.id = s.admin_id
      where s.token_hash = ${hashToken(token)} and s.revoked_at is null and s.expires_at > now() and a.status = 'active'`.execute(trx)).rows[0]);
    if (!row) throw apiError.sessionRevoked();
    return row;
  }

  /** Qui est connecté et ce que son rôle permet : le site masque le reste, l'API le refuse. */
  me(admin: AdminIdentity) {
    return { id: admin.adminId, email: admin.email, role: admin.role, rights: rightsOf(admin.role), sessionExpiresAt: admin.expiresAt };
  }

  /** Action refusée à cause du rôle : gardée dans le journal. */
  async denied(admin: AdminIdentity, right: AdminRight | 'none'): Promise<void> {
    await this.db.withAdmin((trx) => sql`
      insert into audit.audit_log (actor_user_id, action, outcome, resource_type, ip_address, user_agent, details)
      values (${admin.adminId}, 'admin.access.denied', 'denied', 'admin_account', ${admin.ip ?? null}, ${admin.userAgent?.slice(0, 300) ?? null}, ${JSON.stringify({ right })}::jsonb)`.execute(trx));
  }

  async logout(admin: AdminContext): Promise<void> {
    await this.db.withAdmin((trx) => sql`
      update platform.admin_session set revoked_at = now() where id = ${admin.sessionId} and revoked_at is null`.execute(trx));
  }

  private requireKey(): Buffer {
    if (!this.env.adminEncryptionKey) throw apiError.notConfigured('admin_not_configured');
    return this.env.adminEncryptionKey;
  }

  private async registerFailure(adminId: string, meta: { ip?: string; userAgent?: string }): Promise<void> {
    await this.db.withAdmin(async (trx) => {
      await sql`update platform.admin_account
                   set failed_login_count = case when failed_login_count + 1 >= ${MAX_FAILED_LOGINS} then 0 else failed_login_count + 1 end,
                       locked_until = case when failed_login_count + 1 >= ${MAX_FAILED_LOGINS}
                                           then now() + make_interval(mins => ${LOCK_MINUTES}) else locked_until end
                 where id = ${adminId}`.execute(trx);
      await sql`insert into audit.audit_log (action, outcome, resource_type, resource_id, ip_address, user_agent)
                values ('admin.login', 'failure', 'admin_account', ${adminId}, ${meta.ip ?? null}, ${meta.userAgent?.slice(0, 300) ?? null})`.execute(trx);
    });
  }
}

const hashToken = (token: string) => createHash('sha256').update(token).digest();
