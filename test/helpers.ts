import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { Type } from '@nestjs/common';
import * as argon2 from 'argon2';
import { sql } from 'kysely';
import { Client } from 'pg';
import request from 'supertest';

process.env.DATABASE_URL ??= 'postgresql://jobly_api:test-password-0123456789-abcdef@127.0.0.1:5432/jobly_e2e';
process.env.THROTTLE_DISABLED = 'true';
process.env.PAYMENT_PROVIDER ??= 'test';
process.env.PUBLIC_API_URL ??= 'http://api.demo.test';
process.env.WEB_APP_URL ??= 'https://web.demo.test';
process.env.INVITATION_URL ??= 'https://app.demo.test/invitation/';
process.env.PLAY_STORE_URL ??= 'https://play.google.com/store/apps/details?id=test.jobely';
process.env.ACCOUNT_ENCRYPTION_KEY ??= Buffer.alloc(32, 5).toString('base64');
process.env.PAYROLL_ENCRYPTION_KEY ??= Buffer.alloc(32, 9).toString('base64');
process.env.CONTACT_EMAIL ??= 'contact@demo.test';
process.env.JWT_ACCESS_SECRET ??= 'e2e-secret-e2e-secret-e2e-secret-0123456789';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { AuthModule } from '../src/auth/auth.module';
import { TokenService } from '../src/auth/token.service';
import { loadEnv } from '../src/config/env';
import { DbService } from '../src/database/db.service';
import { EmailMessage, EmailSender } from '../src/email/email-sender';
import { PRIVACY_POLICY_VERSION } from '../src/legal/privacy-policy';
import { TERMS_VERSION } from '../src/legal/terms';
import type { RequestContext } from '../src/database/request-context';

/** Versions affichées et acceptées à la création d'un compte. */
export const AGREED = { termsVersion: TERMS_VERSION, privacyPolicyVersion: PRIVACY_POLICY_VERSION };
export const PASSWORD = 'Motdepasse-Solide-2026';
export const uniq = () => `${Date.now()}${Math.floor(Math.random() * 1e6)}`;

/** Faux prestataire : aucun e-mail réel n'est envoyé par les tests. */
export class FakeMailer extends EmailSender {
  configured = true;
  fail = false;
  sent: EmailMessage[] = [];
  async send(m: EmailMessage) {
    if (this.fail) throw new Error('panne simulée');
    this.sent.push(m);
  }
}

/** Requête du propriétaire de la base : préparation de cas que l'API n'a pas le droit de créer. */
export async function asOwner<T extends object = Record<string, never>>(text: string, params: unknown[] = []): Promise<T[]> {
  const client = new Client({ connectionString: process.env.MIGRATION_DATABASE_URL ?? 'postgresql://postgres:postgres@127.0.0.1:5432/jobly_e2e' });
  await client.connect();
  try { return (await client.query(text, params)).rows; } finally { await client.end(); }
}

export interface Session { token: string; ctx: RequestContext }

/** Application de test complète ; `controllers` permet d'ajouter des routes factices. */
export async function createTestApp(controllers: Type[] = []) {
  const mailer = new FakeMailer();
  const mod = await Test.createTestingModule({ imports: [AppModule, AuthModule], controllers })
    .overrideProvider(EmailSender).useValue(mailer).compile();
  const app = mod.createNestApplication<NestExpressApplication>({ rawBody: true });
  configureApp(app, loadEnv());
  await app.init();
  const http = request(app.getHttpServer());
  const db = app.get(DbService);
  const tokens = app.get(TokenService);
  const session = (token: string): Session => ({ token, ctx: tokens.verifyAccess(token) });

  /** « Général », créée avec l'entreprise : une catégorie est obligatoire pour déclarer des heures. */
  const general = new Map<string, Promise<string>>();
  const generalId = (s: Session) => {
    const id = s.ctx.companyId;
    if (!general.has(id)) {
      general.set(id, asOwner<{ id: string }>('select id from worktime.work_category where company_id = $1 order by created_at limit 1', [id]).then((r) => r[0].id));
    }
    return general.get(id)!;
  };

  /** Groupe créé par l'API ; renvoie son identifiant. */
  const addGroup = async (by: Session, memberIds: string[], leaderIds: string[] = [], name = `Groupe ${uniq()}`): Promise<string> => {
    const r = await http.post('/groups').set('Authorization', `Bearer ${by.token}`).send({ name, memberIds, leaderIds });
    expect(r.status).toBe(201);
    return r.body.items.find((g: { name: string }) => g.name === name).id;
  };

  const helpers = {
    app, http, db, mailer, session, addGroup,

    /** Déclare ou corrige des heures, avec la catégorie « Général » si le test n'en donne pas. */
    declareHours: async (s: Session, body: object) =>
      http.post('/time-entries').set('Authorization', `Bearer ${s.token}`).send({ categoryIds: [await generalId(s)], ...body }),
    correctHours: async (s: Session, id: string, body: object) =>
      http.put(`/time-entries/${id}`).set('Authorization', `Bearer ${s.token}`).send({ categoryIds: [await generalId(s)], ...body }),
    get: (path: string, s: Session) => http.get(path).set('Authorization', `Bearer ${s.token}`),

    post: (path: string, s: Session, body: object = {}) => http.post(path).set('Authorization', `Bearer ${s.token}`).send(body),
    put: (path: string, s: Session, body: object) => http.put(path).set('Authorization', `Bearer ${s.token}`).send(body),
    patch: (path: string, s: Session, body: object) => http.patch(path).set('Authorization', `Bearer ${s.token}`).send(body),
    del: (path: string, s: Session) => http.delete(path).set('Authorization', `Bearer ${s.token}`),

    /** Le propriétaire a déjà prouvé son adresse, sauf demande contraire. */
    async registerCompany({ verified = true } = {}): Promise<Session> {
      const r = await http.post('/auth/register-company').send({
        legalName: 'Atelier SARL', displayName: 'Atelier', countryCode: 'TG', currency: 'XOF', timezone: 'Africa/Lome',
        ownerFirstName: 'Amina', ownerLastName: 'Koffi', email: `owner${uniq()}@demo.test`, password: PASSWORD, ...AGREED,
      });
      expect(r.status).toBe(201);
      const s = session(r.body.accessToken);
      if (verified) await asOwner('update platform.user_account set email_verified_at = now() where id = $1', [s.ctx.userId]);
      return s;
    },

    /** Ajoute un membre actif avec un rôle système, puis le connecte. */
    async addMember(owner: Session, roleCode: string, scope: { type: string; id: string | null } = { type: 'company', id: null }): Promise<Session & { employeeId: string }> {
      const email = `membre${uniq()}@demo.test`;
      const hash = await argon2.hash(PASSWORD, { type: argon2.argon2id });
      const user = await db.withAuthFlow((trx) => sql<{ id: string }>`
        insert into platform.user_account (email, password_hash, status) values (${email}, ${hash}, 'active') returning id`.execute(trx));
      const employeeId = await db.withContext(owner.ctx, async (trx) => {
        const m = await sql<{ id: string }>`
          insert into platform.membership (company_id, user_id, status, activated_at)
          values (${owner.ctx.companyId}, ${user.rows[0].id}, 'active', now()) returning id`.execute(trx);
        await sql`insert into iam.role_assignment (company_id, membership_id, role_id, scope_type, scope_id)
          select ${owner.ctx.companyId}, ${m.rows[0].id}, id, ${scope.type}, ${scope.id}::uuid from iam.role where is_system and code = ${roleCode}`.execute(trx);
        const e = await sql<{ id: string }>`
          insert into hr.employee (company_id, membership_id, first_name, last_name, work_email, status)
          values (${owner.ctx.companyId}, ${m.rows[0].id}, 'Kossi', 'Mensah', ${email}, 'active') returning id`.execute(trx);
        return e.rows[0].id;
      });
      const login = await http.post('/auth/login').send({ email, password: PASSWORD });
      expect(login.status).toBe(200);
      return { ...session(login.body.accessToken), employeeId };
    },

    /** Crée une fiche sans compte. */
    async addEmployee(owner: Session, e: {
      firstName?: string; lastName?: string; status?: string; email?: string; number?: string; hiredOn?: string; departmentId?: string;
    } = {}): Promise<string> {
      const status = e.status ?? 'active';
      const r = await db.withContext(owner.ctx, (trx) => sql<{ id: string }>`
        insert into hr.employee (company_id, first_name, last_name, status, archived_at, work_email, employee_number, hired_on, primary_department_id)
        values (${owner.ctx.companyId}, ${e.firstName ?? 'Afi'}, ${e.lastName ?? 'Lawson'}, ${status},
                ${status === 'archived' ? new Date() : null}, ${e.email ?? null}, ${e.number ?? null}, ${e.hiredOn ?? null}::date,
                ${e.departmentId ?? null}::uuid) returning id`.execute(trx));
      return r.rows[0].id;
    },

    async addDepartment(owner: Session, name: string): Promise<string> {
      const r = await db.withContext(owner.ctx, (trx) => sql<{ id: string }>`
        insert into org.department (company_id, name) values (${owner.ctx.companyId}, ${name}) returning id`.execute(trx));
      return r.rows[0].id;
    },

    /** Force l'état administratif ; `paidUntil` (et `graceEndsAt`) ajoute une période payée. */
    async setSubscription(owner: Session, status: string, trialEndsAt: Date | null = null, paidUntil: Date | null = null, graceEndsAt = paidUntil) {
      const id = owner.ctx.companyId;
      await asOwner('update billing.subscription set status = $2, trial_ends_at = $3 where company_id = $1', [id, status, trialEndsAt]);
      if (!paidUntil) return;
      await asOwner(`with i as (
          insert into billing.invoice (company_id, subscription_id, status, kind, plan_id, billing_interval, region_id, currency, price_minor,
                                       subtotal_minor, total_minor, plan_name, buyer_name, buyer_country, expires_at)
          select s.company_id, s.id, 'void', 'start', s.plan_id, 'month', r.id, r.currency, 0, 0, 0, 'x', 'x', 'TG', now()
          from billing.subscription s, billing.price_region r where s.company_id = $1 and r.code = 'uemoa' returning id, plan_id)
        insert into billing.paid_period (company_id, invoice_id, plan_id, billing_interval, value_minor, starts_at, ends_at, grace_ends_at, anchor_day)
        select $1, i.id, i.plan_id, 'month', 0, $2::timestamptz - interval '30 days', $2, $3, 1 from i`, [id, paidUntil, graceEndsAt]);
    },

    /** Un chef d'équipe ; sans personne désignée, son groupe réunit un collègue sans rapport avec le test. */
    async addLeader(owner: Session, memberIds?: string[]): Promise<Session & { employeeId: string }> {
      const leader = await helpers.addMember(owner, 'employee');
      await addGroup(owner, memberIds ?? [await helpers.addEmployee(owner)], [leader.employeeId]);
      return leader;
    },
  };
  return helpers;
}
export type TestApp = Awaited<ReturnType<typeof createTestApp>>;
