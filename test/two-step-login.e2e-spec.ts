import * as argon2 from 'argon2';
import { asOwner, createTestApp, PASSWORD, Session, TestApp, uniq } from './helpers';
import { base32, currentStep, totpCode } from '../src/common/totp';
import { APP_ENV } from '../src/config/config.module';
import type { AppEnv } from '../src/config/env';

const answer = (r: { status: number; body: { code?: string } }) => [r.status, r.body.code];
const fromBase32 = (s: string) => {
  const bits = [...s].map((c) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c).toString(2).padStart(5, '0')).join('');
  return Buffer.from((bits.match(/.{8}/g) ?? []).map((b) => parseInt(b, 2)));
};

describe('Double authentification', () => {
  let t: TestApp;
  let owner: Session;
  let email: string;

  beforeAll(async () => { t = await createTestApp(); });
  afterAll(async () => { await t.app.close(); });
  beforeEach(async () => {
    t.mailer.sent = [];
    owner = await t.registerCompany();
    email = (await t.get('/me', owner)).body.user.email;
  });

  const password = async (s = owner) => expect((await t.post('/auth/confirm-password', s, { password: PASSWORD })).status).toBe(204);
  const login = (over: object = {}) => t.http.post('/auth/login').send({ email, password: PASSWORD, ...over });
  /** Code encore jamais utilisé : la base oublie le dernier pas de temps. */
  const freshCode = async (secret: Buffer, s = owner) => {
    await asOwner('update platform.mfa_factor set last_step = 0 where user_id = $1', [s.ctx.userId]);
    return totpCode(secret, currentStep());
  };
  const wrong = (secret: Buffer) => {
    const near = [-2, -1, 0, 1, 2].map((d) => totpCode(secret, currentStep() + d));
    return ['000000', '111111', '222222', '333333', '444444', '555555'].find((c) => !near.includes(c))!;
  };
  const enable = async (s = owner) => {
    await password(s);
    const setup = await t.post('/me/mfa/setup', s);
    expect(setup.status).toBe(200);
    const secret = fromBase32(setup.body.secret);
    const done = await t.post('/me/mfa/confirm', s, { code: totpCode(secret, currentStep()) });
    expect(done.status).toBe(200);
    return { secret, recoveryCodes: done.body.recoveryCodes as string[] };
  };

  describe('activer', () => {
    it('mot de passe exigé, rien ne change avant le premier code juste, autres appareils déconnectés', async () => {
      const other = t.session((await login()).body.accessToken);
      expect(answer(await t.post('/me/mfa/setup', owner))).toEqual([403, 'password_confirmation_required']);
      await password();
      const { body } = await t.post('/me/mfa/setup', owner);
      const secret = fromBase32(body.secret);
      expect(body.uri).toBe(`otpauth://totp/${encodeURIComponent(`Jobely:${email}`)}?secret=${base32(secret)}&issuer=Jobely`);
      expect((await login()).body.status).toBe('authenticated'); // pas encore active

      expect(answer(await t.post('/me/mfa/confirm', owner, { code: wrong(secret) }))).toEqual([400, 'code_invalid']);
      const done = await t.post('/me/mfa/confirm', owner, { code: totpCode(secret, currentStep()) });
      expect(done.status).toBe(200);
      expect(done.body.recoveryCodes).toHaveLength(10);
      expect(new Set(done.body.recoveryCodes).size).toBe(10);
      expect((await t.get('/me', owner)).body.mfa).toEqual({ enabled: true, recoveryCodesLeft: 10, deadline: null, setupRequired: false });
      expect(answer(await t.get('/me', other))).toEqual([401, 'session_revoked']);
      expect(answer(await t.post('/me/mfa/setup', owner))).toEqual([409, 'mfa_already_enabled']);

      const [row] = await asOwner<{ secret_enc: Buffer }>('select secret_enc from platform.mfa_factor where user_id = $1', [owner.ctx.userId]);
      expect(row.secret_enc.includes(secret)).toBe(false);
      const [log] = await asOwner<{ n: number }>("select count(*)::int as n from audit.audit_log where action = 'account.mfa_enabled' and actor_user_id = $1", [owner.ctx.userId]);
      expect(log.n).toBe(1);
    });

    it('préparation abandonnée : plus valable après une heure', async () => {
      await password();
      const secret = fromBase32((await t.post('/me/mfa/setup', owner)).body.secret);
      await asOwner("update platform.mfa_factor set created_at = now() - interval '61 minutes' where user_id = $1", [owner.ctx.userId]);
      expect(answer(await t.post('/me/mfa/confirm', owner, { code: totpCode(secret, currentStep()) }))).toEqual([400, 'code_expired']);
    });

    it('possible même sans abonnement en cours', async () => {
      await t.setSubscription(owner, 'suspended');
      expect((await enable()).recoveryCodes).toHaveLength(10);
    });
  });

  describe('se connecter', () => {
    it('mot de passe seul : aucune session ni information ; un code ne sert qu\'une fois', async () => {
      const { secret } = await enable();
      const first = await login();
      expect([first.status, first.body]).toEqual([200, { status: 'mfa_required' }]);
      expect(answer(await login({ password: 'Mauvais-mot-de-passe-1', code: await freshCode(secret) }))).toEqual([401, 'invalid_credentials']);
      expect(answer(await login({ code: wrong(secret) }))).toEqual([400, 'code_invalid']);
      const code = await freshCode(secret);
      const ok = await login({ code });
      expect(ok.body.status).toBe('authenticated');
      expect((await t.get('/me', t.session(ok.body.accessToken))).status).toBe(200);
      expect(answer(await login({ code }))).toEqual([400, 'code_invalid']);
    });

    it('le même code envoyé deux fois en même temps n\'ouvre qu\'une session', async () => {
      const { secret } = await enable();
      const code = await freshCode(secret);
      const results = await Promise.all([login({ code }), login({ code }), login({ code })]);
      expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    });

    it('code de secours : une seule fois, quelle que soit sa présentation', async () => {
      const { recoveryCodes: [code] } = await enable();
      const ok = await login({ code: code.toLowerCase().replace('-', ' ') });
      expect(ok.body.status).toBe('authenticated');
      expect((await t.get('/me', t.session(ok.body.accessToken))).body.mfa.recoveryCodesLeft).toBe(9);
      expect(answer(await login({ code }))).toEqual([400, 'code_invalid']);
    });

    it('5 codes faux verrouillent le compte, même envoyés tous ensemble', async () => {
      const { secret } = await enable();
      const results = await Promise.all(Array.from({ length: 12 }, () => login({ code: wrong(secret) })));
      expect(results.filter((r) => r.status === 400)).toHaveLength(5);
      expect(results.filter((r) => r.status === 429)).toHaveLength(7);
      expect((await login({ code: await freshCode(secret) })).status).toBe(429);
      const [{ n }] = await asOwner<{ n: number }>("select count(*)::int as n from platform.login_event where user_id = $1 and kind = 'code_failed'", [owner.ctx.userId]);
      expect(n).toBe(5);
    });

    it('le renouvellement garde la preuve ; une session qui n\'a pas donné de code est refusée', async () => {
      const { secret } = await enable();
      const { body } = await login({ code: await freshCode(secret) });
      const renewed = await t.http.post('/auth/refresh').send({ refreshToken: body.refreshToken });
      const s = t.session(renewed.body.accessToken);
      expect((await t.get('/me', s)).status).toBe(200);
      await asOwner('update platform.device_session set mfa_verified_at = null where id = $1', [s.ctx.sessionId]);
      expect(answer(await t.get('/me', s))).toEqual([401, 'session_revoked']);
    });

    it('mot de passe oublié ne contourne pas le code', async () => {
      const { secret } = await enable();
      t.mailer.sent = [];
      await t.http.post('/auth/password-reset').send({ email });
      for (let i = 0; i < 100 && !t.mailer.sent.length; i++) await new Promise((r) => setTimeout(r, 10));
      const code = /\b\d{6}\b/.exec(t.mailer.sent[0].text!)![0];
      const { body } = await t.http.post('/auth/password-reset/verify').send({ email, code });
      const newPassword = 'Nouveau-Motdepasse-2027';
      expect((await t.http.post('/auth/password-reset/complete').send({ resetToken: body.resetToken, newPassword })).status).toBe(204);
      expect((await login({ password: newPassword })).body).toEqual({ status: 'mfa_required' });
      expect((await login({ password: newPassword, code: await freshCode(secret) })).body.status).toBe('authenticated');
    });

    it('plusieurs entreprises : le code d\'abord, puis le choix, avec le même code', async () => {
      const second = await t.registerCompany();
      await asOwner("insert into platform.membership (company_id, user_id, status, activated_at) values ($1, $2, 'active', now())", [second.ctx.companyId, owner.ctx.userId]);
      const { secret } = await enable();
      expect((await login()).body).toEqual({ status: 'mfa_required' });
      expect((await login({ companyId: second.ctx.companyId })).body).toEqual({ status: 'mfa_required' });
      expect((await login({ code: wrong(secret) })).body.code).toBe('code_invalid');
      const code = await freshCode(secret);
      const choice = await login({ code });
      expect(choice.body.status).toBe('company_selection_required');
      expect(choice.body.companies).toHaveLength(2);
      const ok = await login({ code, companyId: second.ctx.companyId });
      expect(ok.body.company.id).toBe(second.ctx.companyId);
      expect(answer(await login({ code, companyId: owner.ctx.companyId }))).toEqual([400, 'code_invalid']);
    });

    it('clé absente ou changée : refus, jamais de passage sans code', async () => {
      const { secret } = await enable();
      const env = t.app.get<AppEnv>(APP_ENV);
      const key = env.accountEncryptionKey;
      try {
        for (const other of [undefined, Buffer.alloc(32, 1)]) {
          env.accountEncryptionKey = other;
          expect((await login()).body).toEqual({ status: 'mfa_required' });
          expect(answer(await login({ code: totpCode(secret, currentStep()) }))).toEqual([503, 'mfa_not_configured']);
        }
      } finally { env.accountEncryptionKey = key; }
      const other = await t.registerCompany();
      env.accountEncryptionKey = undefined;
      try {
        await password(other);
        expect(answer(await t.post('/me/mfa/setup', other))).toEqual([503, 'mfa_not_configured']);
      } finally { env.accountEncryptionKey = key; }
    });

    it('accepter une invitation avec un compte protégé demande aussi un code', async () => {
      const { secret } = await enable();
      const second = await t.registerCompany();
      const id = await t.addEmployee(second, { email, status: 'pending' });
      const invitation = await t.post(`/employees/${id}/invitation`, second, { delivery: 'link' });
      expect(invitation.status).toBeLessThan(300);
      const token = new URL(invitation.body.link).hash.slice('#token='.length);
      const { body: preview } = await t.http.post('/invitations/preview').send({ token });
      const accept = (over: object = {}) => t.http.post('/invitations/accept').send({ token, password: PASSWORD, privacyPolicyVersion: preview.privacyPolicyVersion, termsVersion: preview.termsVersion, ...over });
      expect(answer(await accept())).toEqual([403, 'mfa_code_required']);
      expect(answer(await accept({ code: wrong(secret) }))).toEqual([400, 'code_invalid']);
      const ok = await accept({ code: await freshCode(secret) });
      expect(ok.status).toBe(200);
      expect((await t.get('/me', t.session(ok.body.accessToken))).body.company.id).toBe(second.ctx.companyId);
    });
  });

  describe('retirer ou renouveler', () => {
    it('désactiver : mot de passe et code, puis e-mail d\'avertissement', async () => {
      const { secret } = await enable();
      await asOwner('update platform.device_session set password_confirmed_at = null where user_id = $1', [owner.ctx.userId]);
      expect(answer(await t.post('/me/mfa/disable', owner, { code: await freshCode(secret) }))).toEqual([403, 'password_confirmation_required']);
      await password();
      expect(answer(await t.post('/me/mfa/disable', owner, { code: wrong(secret) }))).toEqual([400, 'code_invalid']);
      t.mailer.sent = [];
      expect((await t.post('/me/mfa/disable', owner, { code: await freshCode(secret) })).status).toBe(204);
      expect((await login()).body.status).toBe('authenticated');
      expect(t.mailer.sent.map((m) => m.to.email)).toEqual([email]);
      expect(t.mailer.sent[0].text).toContain('contact@demo.test');
      expect(answer(await t.post('/me/mfa/disable', owner, { code: '123456' }))).toEqual([409, 'mfa_not_enabled']);
    });

    it('un code de secours permet de désactiver ; un e-mail non parti ne change pas le résultat', async () => {
      const { recoveryCodes } = await enable();
      t.mailer.fail = true;
      try { expect((await t.post('/me/mfa/disable', owner, { code: recoveryCodes[3] })).status).toBe(204); } finally { t.mailer.fail = false; }
      expect((await t.get('/me', owner)).body.mfa.enabled).toBe(false);
    });

    it('nouveaux codes de secours : les anciens ne valent plus rien', async () => {
      const { secret, recoveryCodes } = await enable();
      const renewed = await t.post('/me/mfa/recovery-codes', owner, { code: await freshCode(secret) });
      expect(renewed.body.recoveryCodes).toHaveLength(10);
      expect(answer(await login({ code: recoveryCodes[0] }))).toEqual([400, 'code_invalid']);
      expect((await login({ code: renewed.body.recoveryCodes[0] })).body.status).toBe('authenticated');
    });
  });

  it('refuse les codes mal formés et les appels sans session', async () => {
    for (const code of ['', '12345', '1234567', 'abc', 'ABCDE-FGH1J', { $ne: 1 }]) {
      expect(answer(await login({ code }))).toEqual([400, 'validation_error']);
    }
    for (const path of ['setup', 'confirm', 'disable', 'recovery-codes']) expect((await t.http.post(`/me/mfa/${path}`).send({ code: '123456' })).status).toBe(401);
  });

  it('la base ne laisse voir ni les secrets ni les codes d\'un autre compte', async () => {
    await enable();
    const hash = await argon2.hash(PASSWORD, { type: argon2.argon2id });
    const [other] = await asOwner<{ id: string }>("insert into platform.user_account (email, password_hash, status) values ($1, $2, 'active') returning id", [`autre${uniq()}@demo.test`, hash]);
    const count = (trx: Parameters<Parameters<typeof t.db.withUser>[1]>[0], table: 'mfa_factor' | 'mfa_recovery_code') =>
      trx.selectFrom(`platform.${table}` as never).select(({ fn }) => fn.countAll().as('n') as never).executeTakeFirstOrThrow() as Promise<{ n: string }>;
    for (const table of ['mfa_factor', 'mfa_recovery_code'] as const) {
      expect(Number((await t.db.withUser(other.id, (trx) => count(trx, table))).n)).toBe(0);
      expect(Number((await t.db.withAuthFlow((trx) => count(trx, table))).n)).toBe(0);
      expect(Number((await t.db.withUser(owner.ctx.userId, (trx) => count(trx, table))).n)).toBeGreaterThan(0);
    }
  });
});
