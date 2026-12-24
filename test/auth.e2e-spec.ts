import { Test } from '@nestjs/testing';
import { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';

// Base de test : migrations appliquées, rôle jobly_api créé (voir README, section Tests).
process.env.DATABASE_URL ??= 'postgresql://jobly_api:test-password-0123456789-abcdef@127.0.0.1:5432/jobly_e2e';
process.env.THROTTLE_DISABLED = 'true';
process.env.JWT_ACCESS_SECRET ??= 'e2e-secret-e2e-secret-e2e-secret-0123456789';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { loadEnv } from '../src/config/env';
import { DbService } from '../src/database/db.service';
import { TokenService } from '../src/auth/token.service';

const PASSWORD = 'Motdepasse-Solide-2026';
const uniq = () => `${Date.now()}${Math.floor(Math.random() * 1e6)}`;
const company = (email: string, name = 'Atelier Démo') => ({
  legalName: `${name} SARL`, displayName: name, countryCode: 'TG', currency: 'XOF', timezone: 'Africa/Lome',
  ownerFirstName: 'Amina', ownerLastName: 'Koffi', email, password: PASSWORD,
});

describe('Authentification et isolation multi-entreprises', () => {
  let app: NestExpressApplication;
  let http: ReturnType<typeof request>;
  let db: DbService;
  let tokens: TokenService;

  beforeAll(async () => {
    const mod = await Test.createTestingModule({ imports: [AppModule] })
      .compile();
    app = mod.createNestApplication<NestExpressApplication>();
    configureApp(app, loadEnv());
    await app.init();
    http = request(app.getHttpServer());
    db = app.get(DbService);
    tokens = app.get(TokenService);
  });
  afterAll(async () => { await app.close(); });

  const register = async (email: string, name?: string) => {
    const r = await http.post('/auth/register-company').send(company(email, name));
    expect(r.status).toBe(201);
    return r.body as { accessToken: string; refreshToken: string; company: { id: string } };
  };

  it('GET /health répond ok', async () => {
    const r = await http.get('/health');
    expect(r.status).toBe(200);
    expect(r.body.status).toBe('ok');
  });

  it('crée une entreprise, connecte le propriétaire et expose /me avec ses permissions', async () => {
    const email = `owner${uniq()}@demo.test`;
    const s = await register(email);
    expect(s.accessToken).toBeTruthy();
    expect(s.refreshToken.length).toBeGreaterThan(20);

    const me = await http.get('/me').set('Authorization', `Bearer ${s.accessToken}`);
    expect(me.status).toBe(200);
    expect(me.body.user.email).toBe(email);
    expect(me.body.company.id).toBe(s.company.id);
    expect(me.body.company.countryCode).toBe('TG');
    expect(me.body.employee.firstName).toBe('Amina');
    expect(me.body.permissions.length).toBeGreaterThan(0);
  });

  it("refuse une adresse déjà utilisée (409) sans créer d'entreprise", async () => {
    const email = `dup${uniq()}@demo.test`;
    await register(email);
    const r = await http.post('/auth/register-company').send(company(email, 'Autre'));
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('email_unavailable');
  });

  it("rejette un mot de passe faible sans renvoyer sa valeur", async () => {
    const r = await http.post('/auth/register-company').send({ ...company(`weak${uniq()}@demo.test`), password: 'court' });
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('validation_error');
    expect(JSON.stringify(r.body)).not.toContain('court');
  });

  it('rejette les champs inconnus et un fuseau horaire invalide', async () => {
    const r1 = await http.post('/auth/login').send({ email: 'a@b.co', password: 'x', isAdmin: true });
    expect(r1.status).toBe(400);
    const r2 = await http.post('/auth/register-company').send({ ...company(`tz${uniq()}@demo.test`), timezone: 'Mars/Olympus' });
    expect(r2.status).toBe(400);
  });

  it('login : identifiants corrects → 200, incorrects → 401 identique pour un compte inconnu', async () => {
    const email = `login${uniq()}@demo.test`;
    await register(email);
    const ok = await http.post('/auth/login').send({ email, password: PASSWORD });
    expect(ok.status).toBe(200);
    expect(ok.body.status).toBe('authenticated');
    const bad = await http.post('/auth/login').send({ email, password: 'Mauvais-mot-de-passe-1' });
    const unknown = await http.post('/auth/login').send({ email: `inconnu${uniq()}@demo.test`, password: 'Mauvais-mot-de-passe-1' });
    expect(bad.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(bad.body.code).toBe(unknown.body.code);
  });

  it('verrouille le compte après 5 échecs (429), même avec le bon mot de passe', async () => {
    const email = `lock${uniq()}@demo.test`;
    await register(email);
    for (let i = 0; i < 5; i++) {
      await http.post('/auth/login').send({ email, password: 'Mauvais-mot-de-passe-1' });
    }
    const r = await http.post('/auth/login').send({ email, password: PASSWORD });
    expect(r.status).toBe(429);
  });

  it('refresh : rotation, puis réutilisation de l\'ancien jeton = révocation de toute la famille', async () => {
    const s = await register(`rot${uniq()}@demo.test`);
    const r1 = await http.post('/auth/refresh').send({ refreshToken: s.refreshToken });
    expect(r1.status).toBe(200);
    expect(r1.body.refreshToken).not.toBe(s.refreshToken);

    const reuse = await http.post('/auth/refresh').send({ refreshToken: s.refreshToken });
    expect(reuse.status).toBe(401);
    expect(reuse.body.code).toBe('refresh_reuse_detected');

    const afterReuse = await http.post('/auth/refresh').send({ refreshToken: r1.body.refreshToken });
    expect(afterReuse.status).toBe(401);
    const me = await http.get('/me').set('Authorization', `Bearer ${r1.body.accessToken}`);
    expect(me.status).toBe(401);
  });

  it('logout révoque la session immédiatement (jeton d\'accès inclus)', async () => {
    const s = await register(`out${uniq()}@demo.test`);
    const out = await http.post('/auth/logout').set('Authorization', `Bearer ${s.accessToken}`);
    expect(out.status).toBe(204);
    const me = await http.get('/me').set('Authorization', `Bearer ${s.accessToken}`);
    expect(me.status).toBe(401);
    expect(me.body.code).toBe('session_revoked');
    const rf = await http.post('/auth/refresh').send({ refreshToken: s.refreshToken });
    expect(rf.status).toBe(401);
  });

  it('refuse les accès sans jeton ou avec un jeton falsifié', async () => {
    expect((await http.get('/me')).status).toBe(401);
    expect((await http.get('/me').set('Authorization', 'Bearer abc.def.ghi')).status).toBe(401);
  });

  it("isole les entreprises : le contexte de A ne voit jamais les données de B", async () => {
    const a = await register(`a${uniq()}@demo.test`, 'Entreprise A');
    const b = await register(`b${uniq()}@demo.test`, 'Entreprise B');
    const ctxA = tokens.verifyAccess(a.accessToken);

    const rows = await db.withContext(ctxA, (trx) =>
      trx.selectFrom('platform.company').select(['id', 'display_name']).execute());
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe(a.company.id);

    const employees = await db.withContext(ctxA, (trx) =>
      trx.selectFrom('hr.employee').select(['company_id']).execute());
    expect(employees.every((e) => e.company_id === a.company.id)).toBe(true);
    expect(b.company.id).not.toBe(a.company.id);
  });
});
