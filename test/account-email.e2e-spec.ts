import { asOwner, createTestApp, PASSWORD, Session, TestApp, uniq } from './helpers';

describe('Vérification de l\'adresse e-mail', () => {
  let t: TestApp;
  let owner: Session;
  beforeAll(async () => { t = await createTestApp(); });
  afterAll(async () => { await t.app.close(); });
  beforeEach(async () => {
    owner = await t.registerCompany({ verified: false });
    Object.assign(t.mailer, { fail: false, configured: true, sent: [] });
  });

  const answer = (r: { status: number; body: { code?: string } }) => [r.status, r.body.code];
  const mail = () => `nouvelle${uniq()}@demo.test`;
  const profile = async (s = owner) => (await t.get('/me', s)).body.user as { email: string; emailVerified: boolean };
  const send = (body: object = {}, s = owner) => t.post('/me/email/code', s, body);
  const verify = (code: string, s = owner) => t.post('/me/email/verify', s, { code });
  const password = async (s = owner) => expect((await t.post('/auth/confirm-password', s, { password: PASSWORD })).status).toBe(204);
  const lastCode = () => /\b\d{6}\b/.exec(t.mailer.sent.at(-1)!.text!)![0];
  const getCode = async (body: object = {}, s = owner) => {
    const r = await send(body, s);
    expect(r.status).toBe(200);
    return lastCode();
  };
  const other = (code: string, n = 1) => String((Number(code) + n) % 1_000_000).padStart(6, '0');
  const age = (minutes: number, s = owner) => asOwner(`update platform.email_verification
    set created_at = created_at - make_interval(mins => $2), expires_at = expires_at - make_interval(mins => $2) where user_id = $1`, [s.ctx.userId, minutes]);
  const login = (email: string) => t.http.post('/auth/login').send({ email, password: PASSWORD });

  it('à l\'inscription l\'adresse n\'est pas vérifiée ; le code reçu la vérifie, une seule fois', async () => {
    const before = await profile();
    expect(before.emailVerified).toBe(false);
    const code = await getCode();
    expect(t.mailer.sent[0].to).toEqual({ email: before.email, name: 'Amina' });
    expect(t.mailer.sent[0].subject).not.toContain(code);
    expect((await verify(code)).status).toBe(204);
    expect(await profile()).toMatchObject({ email: before.email, emailVerified: true });
    expect(answer(await verify(code))).toEqual([400, 'code_expired']);
    expect(answer(await send())).toEqual([409, 'email_already_verified']);
    const [log] = await asOwner<{ details: object }>("select details from audit.audit_log where action = 'account.email_verified' and actor_user_id = $1", [owner.ctx.userId]);
    expect(log.details).toEqual({ changed: false });
  });

  it('5 essais, 15 minutes, et seul le dernier code compte', async () => {
    let code = await getCode();
    for (let i = 1; i <= 4; i++) expect(answer(await verify(other(code, i)))).toEqual([400, 'code_invalid']);
    expect(answer(await verify(other(code, 5)))).toEqual([400, 'code_expired']);
    expect(answer(await verify(code))).toEqual([400, 'code_expired']);
    const old = await getCode();
    code = await getCode();
    if (old !== code) expect(answer(await verify(old))).toEqual([400, 'code_invalid']);
    await age(16);
    expect(answer(await verify(code))).toEqual([400, 'code_expired']);
  });

  it('5 envois par heure et 10 par jour ; un envoi échoué ne compte pas', async () => {
    t.mailer.fail = true;
    expect(answer(await send())).toEqual([502, 'email_send_failed']);
    t.mailer.fail = false;
    for (let round = 0; round < 2; round++) {
      for (let i = 0; i < 5; i++) await getCode();
      expect(answer(await send())).toEqual([429, 'rate_limited']);
      await age(61);
    }
    expect(answer(await send())).toEqual([429, 'rate_limited']);
  });

  it('plusieurs comptes ne contournent pas la limite vers une même adresse', async () => {
    const target = mail();
    const second = await t.registerCompany({ verified: false });
    await password();
    await password(second);
    for (let i = 0; i < 5; i++) await getCode({ email: target }, i % 2 ? owner : second);
    expect(answer(await send({ email: target }))).toEqual([429, 'rate_limited']);
  });

  it('envoi non configuré : 503', async () => {
    t.mailer.configured = false;
    expect(answer(await send())).toEqual([503, 'email_not_configured']);
  });

  describe('corriger une adresse mal saisie', () => {
    it('mot de passe exigé ; rien ne change avant le code ; ensuite connexion et fiche suivent', async () => {
      const before = (await profile()).email;
      const target = mail();
      expect(answer(await send({ email: target }))).toEqual([403, 'password_confirmation_required']);
      expect(t.mailer.sent).toEqual([]);
      await password();
      const code = await getCode({ email: ` ${target.toUpperCase()} ` });
      expect(t.mailer.sent[0].to.email).toBe(target);
      expect(await profile()).toMatchObject({ email: before, emailVerified: false });

      expect((await verify(code)).status).toBe(204);
      expect(await profile()).toMatchObject({ email: target, emailVerified: true });
      expect((await login(target)).status).toBe(200);
      expect(answer(await login(before))).toEqual([401, 'invalid_credentials']);
      const [fiche] = await asOwner<{ work_email: string }>('select work_email::text from hr.employee where membership_id = $1', [owner.ctx.membershipId]);
      expect(fiche.work_email).toBe(target);
      const [log] = await asOwner<{ details: object }>("select details from audit.audit_log where action = 'account.email_verified' and actor_user_id = $1", [owner.ctx.userId]);
      expect(log.details).toEqual({ changed: true });
      // L'ancienne adresse n'a jamais été prouvée : elle peut être celle d'un inconnu.
      expect(t.mailer.sent.map((m) => m.to.email)).toEqual([target]);
    });

    it('une adresse professionnelle différente, choisie par l\'entreprise, n\'est pas touchée', async () => {
      await asOwner("update hr.employee set work_email = 'rh-atelier@demo.test' where membership_id = $1", [owner.ctx.membershipId]);
      await password();
      await verify(await getCode({ email: mail() }));
      const [fiche] = await asOwner<{ work_email: string }>('select work_email::text from hr.employee where membership_id = $1', [owner.ctx.membershipId]);
      expect(fiche.work_email).toBe('rh-atelier@demo.test');
    });

    it('un code de mot de passe envoyé à l\'ancienne adresse ne sert plus', async () => {
      const before = (await profile()).email;
      await t.http.post('/auth/password-reset').send({ email: before });
      for (let i = 0; i < 100 && !t.mailer.sent.length; i++) await new Promise((r) => setTimeout(r, 10));
      const token = (await t.http.post('/auth/password-reset/verify').send({ email: before, code: lastCode() })).body.resetToken;
      expect(token).toBeTruthy();
      await password();
      await verify(await getCode({ email: mail() }));
      expect(answer(await t.http.post('/auth/password-reset/complete').send({ resetToken: token, newPassword: 'Nouveau-Motdepasse-2027' }))).toEqual([400, 'code_expired']);
    });

    it('adresse d\'un autre compte : refusée, même si elle a été prise pendant l\'attente du code', async () => {
      const taken = (await profile(await t.registerCompany())).email;
      const target = mail();
      await password();
      expect(answer(await send({ email: taken }))).toEqual([409, 'email_unavailable']);
      const code = await getCode({ email: target });
      const s = await t.registerCompany();
      await asOwner('update platform.user_account set email = $2 where id = $1', [s.ctx.userId, target]);
      expect(answer(await verify(code))).toEqual([409, 'email_unavailable']);
      expect((await profile()).emailVerified).toBe(false);
    });
  });

  describe('changer une adresse déjà vérifiée', () => {
    let member: Session;
    let before: string;
    beforeEach(async () => {
      member = await t.registerCompany();
      before = (await profile(member)).email;
    });

    it('mot de passe exigé, code à la nouvelle adresse, ancienne prévenue sans dévoiler la nouvelle', async () => {
      const target = mail();
      expect(answer(await send({ email: target }, member))).toEqual([403, 'password_confirmation_required']);
      await password(member);
      const code = await getCode({ email: target }, member);
      expect(await profile(member)).toMatchObject({ email: before, emailVerified: true });
      expect((await login(before)).status).toBe(200);
      expect(answer(await verify(other(code), member))).toEqual([400, 'code_invalid']);
      expect((await verify(code, member)).status).toBe(204);

      expect(await profile(member)).toMatchObject({ email: target, emailVerified: true });
      expect((await login(target)).status).toBe(200);
      expect(answer(await login(before))).toEqual([401, 'invalid_credentials']);
      const warning = t.mailer.sent.at(-1)!;
      expect(warning.to.email).toBe(before);
      expect(warning.subject).toContain('a changé');
      expect(warning.text).toContain('contact@demo.test');
      expect(JSON.stringify(warning)).not.toContain(target);
    });

    it('mot de passe oublié suit la nouvelle adresse', async () => {
      const target = mail();
      await password(member);
      await verify(await getCode({ email: target }, member), member);
      t.mailer.sent = [];
      await t.http.post('/auth/password-reset').send({ email: before });
      await t.http.post('/auth/password-reset').send({ email: target });
      for (let i = 0; i < 100 && !t.mailer.sent.length; i++) await new Promise((r) => setTimeout(r, 10));
      await new Promise((r) => setTimeout(r, 50));
      expect(t.mailer.sent.map((m) => m.to.email)).toEqual([target]);
    });

    it('avertissement non parti : le changement reste fait', async () => {
      const target = mail();
      await password(member);
      const code = await getCode({ email: target }, member);
      t.mailer.fail = true;
      expect((await verify(code, member)).status).toBe(204);
      expect((await profile(member)).email).toBe(target);
    });

    it('abandonner ne change rien ; la même adresse ou celle d\'un autre compte est refusée', async () => {
      await password(member);
      expect(answer(await send({ email: before.toUpperCase() }, member))).toEqual([409, 'email_already_verified']);
      expect(answer(await send({ email: (await profile()).email }, member))).toEqual([409, 'email_unavailable']);
      await getCode({ email: mail() }, member);
      await age(16, member);
      expect(answer(await verify(lastCode(), member))).toEqual([400, 'code_expired']);
      expect(await profile(member)).toMatchObject({ email: before, emailVerified: true });
    });

    it('dans plusieurs entreprises : chaque fiche à cette adresse suit, celles des autres non', async () => {
      const second = await t.registerCompany();
      const colleague = await t.addEmployee(second, { email: 'collegue@demo.test' });
      const id = await t.addEmployee(second, { email: before });
      await asOwner(`with m as (insert into platform.membership (company_id, user_id, status, activated_at) values ($1, $2, 'active', now()) returning id)
        update hr.employee set membership_id = (select id from m) where id = $3`, [second.ctx.companyId, member.ctx.userId, id]);
      const target = mail();
      await password(member);
      await verify(await getCode({ email: target }, member), member);
      const address = async (employee: string) => (await t.get(`/employees/${employee}`, second)).body.workEmail;
      expect(await address(id)).toBe(target);
      expect(await address(colleague)).toBe('collegue@demo.test');
    });
  });

  it('le code d\'une personne ne sert pas à une autre', async () => {
    const stranger = await t.registerCompany({ verified: false });
    const code = await getCode();
    expect(answer(await verify(code, stranger))).toEqual([400, 'code_expired']);
    await getCode({}, stranger);
    if (lastCode() !== code) expect(answer(await verify(code, stranger))).toEqual([400, 'code_invalid']);
    expect((await profile(stranger)).emailVerified).toBe(false);
    expect((await verify(code)).status).toBe(204);
  });

  it('sans adresse vérifiée : invitation par e-mail refusée, lien possible, le reste ouvert', async () => {
    const id = await t.addEmployee(owner);
    const invite = (delivery: string) => t.post(`/employees/${id}/invitation`, owner, { delivery, email: mail() });
    expect(answer(await invite('email'))).toEqual([403, 'email_not_verified']);
    expect(t.mailer.sent).toEqual([]);
    expect((await t.get(`/employees/${id}`, owner)).body.status).toBe('active');
    expect((await invite('link')).status).toBe(201);
    expect((await t.get('/subscription', owner)).status).toBe(200);
    await verify(await getCode());
    expect((await invite('email')).status).toBe(201);
  });

  it('refuse les données mal formées et les appels sans session', async () => {
    for (const r of [send({ email: 'x' }), send({ autre: 1 }), verify('12345'), verify('abcdef')]) expect(answer(await r)).toEqual([400, 'validation_error']);
    expect((await t.http.post('/me/email/code').send({})).status).toBe(401);
    expect((await t.http.post('/me/email/verify').send({ code: '000000' })).status).toBe(401);
  });

  it('la base refuse à l\'API la table et la vérification directe d\'un autre compte', async () => {
    const { sql } = await import('kysely');
    await expect(t.db.withContext(owner.ctx, (trx) => sql`select * from platform.email_verification`.execute(trx))).rejects.toThrow(/permission denied/);
    const s = await t.registerCompany({ verified: false });
    await t.db.withContext(owner.ctx, (trx) => sql`update platform.user_account set email_verified_at = now() where id = ${s.ctx.userId}`.execute(trx));
    expect((await profile(s)).emailVerified).toBe(false);
  });
});
