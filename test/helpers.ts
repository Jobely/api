import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { Type } from '@nestjs/common';
import * as argon2 from 'argon2';
import { sql } from 'kysely';
import request from 'supertest';

process.env.DATABASE_URL ??= 'postgresql://jobly_api:test-password-0123456789-abcdef@127.0.0.1:5432/jobly_e2e';
process.env.THROTTLE_DISABLED = 'true';
process.env.INVITATION_URL ??= 'https://app.demo.test/invitation';
process.env.JWT_ACCESS_SECRET ??= 'e2e-secret-e2e-secret-e2e-secret-0123456789';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { AuthModule } from '../src/auth/auth.module';
import { TokenService } from '../src/auth/token.service';
import { loadEnv } from '../src/config/env';
import { DbService } from '../src/database/db.service';
import { EmailMessage, EmailSender } from '../src/email/email-sender';
import type { RequestContext } from '../src/database/request-context';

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

export interface Session { token: string; ctx: RequestContext }

/** Application de test complète ; `controllers` permet d'ajouter des routes factices. */
export async function createTestApp(controllers: Type[] = []) {
  const mailer = new FakeMailer();
  const mod = await Test.createTestingModule({ imports: [AppModule, AuthModule], controllers })
    .overrideProvider(EmailSender).useValue(mailer).compile();
  const app = mod.createNestApplication<NestExpressApplication>();
  configureApp(app, loadEnv());
  await app.init();
  const http = request(app.getHttpServer());
  const db = app.get(DbService);
  const tokens = app.get(TokenService);
  const session = (token: string): Session => ({ token, ctx: tokens.verifyAccess(token) });

  return {
    app, http, db, mailer, session,
    get: (path: string, s: Session) => http.get(path).set('Authorization', `Bearer ${s.token}`),

    post: (path: string, s: Session, body: object = {}) => http.post(path).set('Authorization', `Bearer ${s.token}`).send(body),
    patch: (path: string, s: Session, body: object) => http.patch(path).set('Authorization', `Bearer ${s.token}`).send(body),
    del: (path: string, s: Session) => http.delete(path).set('Authorization', `Bearer ${s.token}`),

    async registerCompany(): Promise<Session> {
      const r = await http.post('/auth/register-company').send({
        legalName: 'Atelier SARL', displayName: 'Atelier', countryCode: 'TG', currency: 'XOF', timezone: 'Africa/Lome',
        ownerFirstName: 'Amina', ownerLastName: 'Koffi', email: `owner${uniq()}@demo.test`, password: PASSWORD,
      });
      expect(r.status).toBe(201);
      return session(r.body.accessToken);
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

    setSubscription: (owner: Session, status: string, trialEndsAt: Date | null = null, graceEndsAt: Date | null = null) =>
      db.withContext(owner.ctx, (trx) => sql`
        update billing.subscription set status = ${status}, trial_ends_at = ${trialEndsAt}, grace_ends_at = ${graceEndsAt}
        where company_id = ${owner.ctx.companyId}`.execute(trx), { allowInactiveSubscription: true }),
  };
}
export type TestApp = Awaited<ReturnType<typeof createTestApp>>;
