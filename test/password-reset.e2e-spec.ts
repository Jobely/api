import { asOwner, createTestApp, PASSWORD, Session, TestApp, uniq } from './helpers';

const NEW_PASSWORD = 'Nouveau-Motdepasse-2027';

describe('Mot de passe oublié', () => {
  let t: TestApp;
  beforeAll(async () => { t = await createTestApp(); });
  afterAll(async () => { await t.app.close(); });
  beforeEach(() => { t.mailer.sent = []; t.mailer.fail = false; t.mailer.configured = true; });

  const ask = (email: string) => t.http.post('/auth/password-reset').send({ email });
  const verify = (email: string, code: string) => t.http.post('/auth/password-reset/verify').send({ email, code });
  const complete = (resetToken: string, newPassword = NEW_PASSWORD) => t.http.post('/auth/password-reset/complete').send({ resetToken, newPassword });
  const login = (email: string, password: string) => t.http.post('/auth/login').send({ email, password });
  const answer = (r: { status: number; body: { code?: string } }) => [r.status, r.body.code];
  const emailOf = async (s: Session) => (await asOwner<{ email: string }>('select email::text from platform.user_account where id = $1', [s.ctx.userId]))[0].email;

  /** L'envoi part après la réponse. */
  const mail = async (subject: string) => {
    for (let i = 0; i < 100; i++) {
      const m = t.mailer.sent.find((x) => x.subject.includes(subject));
      if (m) return m;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error(`Aucun e-mail « ${subject} »`);
  };
  const quiet = () => new Promise((r) => setTimeout(r, 100));
  const askCode = async (email: string) => {
    t.mailer.sent = [];
    expect((await ask(email)).status).toBe(204);
    return /\b\d{6}\b/.exec((await mail('Votre code')).text!)![0];
  };
  const other = (code: string, n = 1) => String((Number(code) + n) % 1_000_000).padStart(6, '0');
  const tokenFor = async (email: string) => (await verify(email, await askCode(email))).body.resetToken as string;
  const age = (email: string, minutes: number) => asOwner(`update platform.password_reset r
      set created_at = r.created_at - make_interval(mins => $2), expires_at = r.expires_at - make_interval(mins => $2), token_expires_at = r.token_expires_at - make_interval(mins => $2)
      from platform.user_account u where u.id = r.user_id and u.email = $1`, [email, minutes]);

  it('code, nouveau mot de passe, connexion : toutes les sessions sont fermées et la personne est prévenue', async () => {
    const owner = await t.registerCompany({ verified: false });
    const email = await emailOf(owner);
    const second = t.session((await login(email, PASSWORD)).body.accessToken);
    const stranger = await t.registerCompany();

    const code = await askCode(` ${email.toUpperCase()} `);
    const sent = await mail('Votre code');
    expect(sent.to).toEqual({ email, name: 'Amina' });
    expect(sent.subject).not.toContain(code);
    expect(sent.html).toContain(code);

    const checked = await verify(email, code);
    expect(checked.status).toBe(200);
    expect((await complete(checked.body.resetToken)).status).toBe(204);
    const warning = await mail('a été changé');
    expect(warning.to.email).toBe(email);
    expect(JSON.stringify(warning)).not.toContain(NEW_PASSWORD);

    for (const s of [owner, second]) expect(answer(await t.get('/me', s))).toEqual([401, 'session_revoked']);
    expect((await t.get('/me', stranger)).status).toBe(200);
    expect(answer(await login(email, PASSWORD))).toEqual([401, 'invalid_credentials']);
    expect((await login(email, NEW_PASSWORD)).status).toBe(200);

    const [log] = await asOwner<{ company_id: string; details: object }>(
      "select company_id, details from audit.audit_log where action = 'account.credentials_reset' and actor_user_id = $1", [owner.ctx.userId]);
    expect(log).toEqual({ company_id: owner.ctx.companyId, details: {} });
    const [user] = await asOwner<{ verified: boolean }>('select email_verified_at is not null as verified from platform.user_account where id = $1', [owner.ctx.userId]);
    expect(user.verified).toBe(true);
  });

  it('ne garde ni adresse, ni code, ni jeton en clair', async () => {
    const email = await emailOf(await t.registerCompany());
    const code = await askCode(email);
    const token = (await verify(email, code)).body.resetToken;
    const rows = JSON.stringify(await asOwner(`select encode(address_hash, 'escape') a, encode(code_hash, 'escape') c, encode(token_hash, 'escape') t
      from platform.password_reset r join platform.user_account u on u.id = r.user_id where u.email = $1`, [email]));
    for (const secret of [email, code, token]) expect(rows).not.toContain(secret);
  });

  it('adresse inconnue : mêmes réponses qu\'un vrai compte, à chaque étape, et aucun e-mail', async () => {
    const known = await emailOf(await t.registerCompany());
    const unknown = `inconnu${uniq()}@demo.test`;
    const seen: Record<string, unknown[]> = { known: [], unknown: [] };
    for (const [name, email] of [['known', known], ['unknown', unknown]]) {
      const log = seen[name];
      log.push(answer(await verify(email, '000000'))); // aucune demande
      const first = await ask(email);
      log.push([first.status, first.body, first.text]);
      const code = name === 'known' ? /\b\d{6}\b/.exec((await mail('Votre code')).text!)![0] : '123456';
      for (let i = 1; i <= 6; i++) log.push(answer(await verify(email, other(code, i))));
      for (let i = 0; i < 5; i++) log.push(answer(await ask(email)));
    }
    expect(seen.unknown).toEqual(seen.known);
    expect(seen.known).toEqual([
      [400, 'code_expired'], [204, {}, ''],
      ...Array(4).fill([400, 'code_invalid']), [400, 'code_expired'], [400, 'code_expired'],
      ...Array(4).fill([204, undefined]), [429, 'rate_limited'],
    ]);
    await quiet();
    expect(t.mailer.sent.filter((m) => m.to.email === unknown)).toEqual([]);
  });

  it('après 5 essais faux, même le bon code est refusé', async () => {
    const email = await emailOf(await t.registerCompany());
    const code = await askCode(email);
    for (let i = 1; i <= 5; i++) await verify(email, other(code, i));
    expect(answer(await verify(email, code))).toEqual([400, 'code_expired']);
    expect((await verify(email, await askCode(email))).status).toBe(200);
  });

  it('des essais envoyés en même temps ne dépassent pas la limite', async () => {
    const email = await emailOf(await t.registerCompany());
    const code = await askCode(email);
    const results = await Promise.all(Array.from({ length: 12 }, (_, i) => verify(email, other(code, i + 1))));
    expect(results.filter((r) => r.body.code === 'code_invalid')).toHaveLength(4);
  });

  it('seul le dernier code compte, il expire après 15 minutes et ne sert qu\'une fois', async () => {
    const email = await emailOf(await t.registerCompany());
    const old = await askCode(email);
    let code = await askCode(email);
    if (old !== code) expect(answer(await verify(email, old))).toEqual([400, 'code_invalid']);
    expect((await verify(email, code)).status).toBe(200);
    expect(answer(await verify(email, code))).toEqual([400, 'code_expired']);
    code = await askCode(email);
    await age(email, 16);
    expect(answer(await verify(email, code))).toEqual([400, 'code_expired']);
  });

  it('5 demandes par heure et 10 par jour pour une adresse', async () => {
    const email = await emailOf(await t.registerCompany());
    for (const batch of [5, 5]) {
      for (let i = 0; i < batch; i++) expect((await ask(email)).status).toBe(204);
      expect(answer(await ask(email))).toEqual([429, 'rate_limited']);
      await age(email, 61);
    }
    expect(answer(await ask(email))).toEqual([429, 'rate_limited']);
    await age(email, 24 * 60);
    expect((await ask(email)).status).toBe(204);
    const [left] = await asOwner<{ n: number }>('select count(*)::int n from platform.password_reset r join platform.user_account u on u.id = r.user_id where u.email = $1', [email]);
    expect(left.n).toBe(1); // les demandes de plus d'un jour sont effacées
  });

  it('jeton : usage unique, 15 minutes, mot de passe solide exigé sans le perdre', async () => {
    const email = await emailOf(await t.registerCompany());
    const token = await tokenFor(email);
    for (const weak of ['court1A', 'sansmajuscule2027', 'SansAucunChiffre']) expect(answer(await complete(token, weak))).toEqual([400, 'validation_error']);
    const both = await Promise.all([complete(token), complete(token)]);
    expect(both.map((r) => r.status).sort()).toEqual([204, 400]);
    expect(answer(await complete(token))).toEqual([400, 'code_expired']);

    const late = await tokenFor(email);
    await age(email, 16);
    expect(answer(await complete(late))).toEqual([400, 'code_expired']);
    expect(answer(await complete('jeton-invente-jeton-invente'))).toEqual([400, 'code_expired']);
  });

  it('un nouveau mot de passe annule les autres demandes en cours', async () => {
    const email = await emailOf(await t.registerCompany());
    const first = await tokenFor(email);
    const second = await tokenFor(email);
    expect((await complete(second)).status).toBe(204);
    expect(answer(await complete(first, 'Encore-Un-Autre-2027'))).toEqual([400, 'code_expired']);
    expect((await login(email, NEW_PASSWORD)).status).toBe(200);
  });

  it('déverrouille un compte bloqué après 5 échecs', async () => {
    const email = await emailOf(await t.registerCompany());
    for (let i = 0; i < 5; i++) await login(email, 'Mauvais-Motdepasse-1');
    expect((await login(email, PASSWORD)).status).toBe(429);
    await complete(await tokenFor(email));
    expect((await login(email, NEW_PASSWORD)).status).toBe(200);
  });

  it('mot de passe provisoire, même expiré : remplacé par un autre, jamais gardé', async () => {
    const owner = await t.registerCompany();
    const member = await t.addMember(owner, 'employee');
    await asOwner("update platform.user_account set temporary_password_expires_at = now() - interval '1 day' where id = $1", [member.ctx.userId]);
    const email = await emailOf(member);
    expect(answer(await login(email, PASSWORD))).toEqual([403, 'temporary_password_expired']);
    const token = await tokenFor(email);
    expect(answer(await complete(token, PASSWORD))).toEqual([400, 'validation_error']);
    expect((await complete(token)).status).toBe(204);
    const session = t.session((await login(email, NEW_PASSWORD)).body.accessToken);
    expect((await t.get('/me', session)).body.passwordChangeRequired).toBe(false);
  });

  it('compte désactivé : aucun code, et un jeton déjà obtenu ne sert plus', async () => {
    const s = await t.registerCompany();
    const email = await emailOf(s);
    const token = await tokenFor(email);
    await asOwner("update platform.user_account set status = 'disabled' where id = $1", [s.ctx.userId]);
    expect(answer(await complete(token))).toEqual([400, 'code_expired']);
    t.mailer.sent = [];
    expect((await ask(email)).status).toBe(204);
    await quiet();
    expect(t.mailer.sent).toEqual([]);
  });

  it('reste possible quand l\'abonnement de l\'entreprise est terminé', async () => {
    const owner = await t.registerCompany();
    await t.setSubscription(owner, 'trialing', new Date(Date.now() - 86_400_000));
    const email = await emailOf(owner);
    expect((await complete(await tokenFor(email))).status).toBe(204);
    expect((await login(email, NEW_PASSWORD)).status).toBe(200);
  });

  it('envoi non configuré : 503 pour tous ; panne d\'envoi : même réponse', async () => {
    const email = await emailOf(await t.registerCompany());
    t.mailer.configured = false;
    for (const e of [email, `inconnu${uniq()}@demo.test`]) expect(answer(await ask(e))).toEqual([503, 'email_not_configured']);
    t.mailer.configured = true;
    t.mailer.fail = true;
    expect((await ask(email)).status).toBe(204);
    await quiet();
  });

  it('refuse les données mal formées', async () => {
    for (const r of [ask('pas-un-email'), verify('a@demo.test', '12345'), verify('a@demo.test', "1' or 1"), complete('court')]) {
      expect(answer(await r)).toEqual([400, 'validation_error']);
    }
  });

  it('la base refuse à l\'API de lire ou d\'écrire les demandes directement', async () => {
    const { sql } = await import('kysely');
    for (const q of ['select * from platform.password_reset', 'delete from platform.password_reset', "update platform.password_reset set attempts = 0"]) {
      await expect(t.db.withAuthFlow((trx) => sql.raw(q).execute(trx))).rejects.toThrow(/permission denied/);
    }
  });
});
