import { createServer, Server } from 'http';
import type { AddressInfo } from 'net';
import { sql } from 'kysely';
import { AssistantPurgeService } from '../src/assistant/assistant-purge.service';
import { APP_ENV } from '../src/config/config.module';
import { loadEnv, type AppEnv } from '../src/config/env';
import { asOwner, createTestApp, PASSWORD, Session, TestApp } from './helpers';

type Member = Session & { employeeId: string };
interface Sent { model: string; messages: { role: string; content: string }[]; max_completion_tokens: number }

const ACCOUNT = 'a'.repeat(32);
const TOTAL = 100_000;
const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);

/** Faux Cloudflare : garde ce qu'il reçoit et répond ce que le test demande. Aucun appel réel. */
class FakeCloudflare {
  sent: Sent[] = [];
  answer = 'D\'accord.';
  error?: { status: number; body: string };
  url = '';
  private server!: Server;

  async start() {
    this.server = createServer(async (req, res) => {
      let raw = '';
      for await (const c of req) raw += c;
      const reply = (status: number, body: string) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(body); };
      if (req.url !== `/client/v4/accounts/${ACCOUNT}/ai/v1/chat/completions` || req.headers.authorization !== 'Bearer jeton-ia') return reply(401, '{}');
      if (this.error) return reply(this.error.status, this.error.body);
      this.sent.push(JSON.parse(raw));
      reply(200, JSON.stringify({ choices: [{ message: { role: 'assistant', content: this.answer }, finish_reason: 'stop' }], usage: { prompt_tokens: 900, completion_tokens: 40 } }));
    });
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }
  stop() { return new Promise((r) => this.server.close(r)); }
}

describe('Jobe, l\'assistant des responsables', () => {
  const ai = new FakeCloudflare();
  let t: TestApp;
  let owner: Session;
  beforeAll(async () => {
    await ai.start();
    Object.assign(process.env, { CLOUDFLARE_ACCOUNT_ID: ACCOUNT, CLOUDFLARE_AI_TOKEN: 'jeton-ia', CLOUDFLARE_API_URL: ai.url, ASSISTANT_DAILY_TOTAL: String(TOTAL) });
    t = await createTestApp();
  });
  beforeEach(async () => {
    Object.assign(ai, { sent: [], answer: 'D\'accord.', error: undefined });
    owner = await t.registerCompany();
  });
  afterAll(async () => { await t.app.close(); await ai.stop(); });

  const code = (r: { status: number; body: { code?: string } }) => [r.status, r.body.code];
  const enable = async (by = owner, enabled = true) => t.put('/assistant/settings', by, { enabled });
  const ask = (s: Session, text = 'Où en est l\'équipe ?') => t.post('/assistant/messages', s, { text });
  const state = async (s: Session) => (await t.get('/assistant', s)).body;
  const rename = (id: string, first: string, last: string) => asOwner('update hr.employee set first_name = $2, last_name = $3 where id = $1', [id, first, last]);
  const member = async (role: string, first: string, last: string): Promise<Member> => {
    const m = await t.addMember(owner, role);
    await rename(m.employeeId, first, last);
    return m;
  };
  const declare = async (s: Session, date: string, end = '12:00', comment?: string) =>
    expect((await t.declareHours(s, { date, start: '08:00', end, breakMinutes: 0, comment })).status).toBe(201);
  const limit = (value: number | null) => asOwner(
    `insert into billing.entitlement_override (company_id, key, value, reason, created_by) values ($1, 'ai.daily_messages', $2::jsonb, 'test', 'test')`, [owner.ctx.companyId, JSON.stringify(value)]);
  const facts = () => ai.sent.at(-1)!.messages[0].content.split('\nDONNÉES\n')[1];

  describe('activation et accès', () => {
    it('désactivé au départ ; seul le propriétaire l\'active, et le journal le garde', async () => {
      const hr = await member('hr_manager', 'Efua', 'Tetteh');
      expect(await state(hr)).toMatchObject({ available: true, enabled: false, canEnable: false, used: 0, limit: 10, messages: [] });
      expect(code(await ask(hr))).toEqual([409, 'assistant_disabled']);
      expect(code(await enable(hr))).toEqual([403, 'permission_denied']);
      expect((await enable()).body).toMatchObject({ enabled: true, canEnable: true });
      expect((await ask(hr)).status).toBe(200);
      expect((await enable(owner, false)).body.enabled).toBe(false);
      expect(code(await ask(hr))).toEqual([409, 'assistant_disabled']);
      expect(ai.sent).toHaveLength(1);
      const journal = (await t.get('/audit?category=access', owner)).body.items.map((i: { action: string }) => i.action);
      expect(journal).toEqual(expect.arrayContaining(['assistant.enabled', 'assistant.disabled']));
    });

    it.each([['company_owner', 200], ['company_admin', 200], ['hr_manager', 200], ['payroll_manager', 403], ['finance_manager', 403], ['employee', 403]])('%s : %i', async (role, status) => {
      await enable();
      expect((await ask(await member(role, 'Efua', 'Tetteh'))).status).toBe(status);
    });

    it('l\'activation d\'une entreprise ne vaut pas pour une autre', async () => {
      await enable();
      const other = await t.registerCompany();
      expect(code(await ask(other))).toEqual([409, 'assistant_disabled']);
    });

    it('abonnement terminé, module retiré de la formule, serveur sans fournisseur', async () => {
      await enable();
      const env = t.app.get<AppEnv>(APP_ENV);
      const kept = env.assistant;
      env.assistant = undefined;
      expect(await state(owner)).toMatchObject({ available: false });
      expect(code(await ask(owner))).toEqual([503, 'assistant_not_configured']);
      env.assistant = kept;
      await asOwner(`insert into billing.entitlement_override (company_id, key, value, reason, created_by) values ($1, 'module.ai', 'false', 'test', 'test')`, [owner.ctx.companyId]);
      expect(code(await ask(owner))).toEqual([403, 'module_not_included']);
      await t.setSubscription(owner, 'expired');
      expect(code(await ask(owner))).toEqual([402, 'subscription_restricted']);
      expect(ai.sent).toHaveLength(0);
    });
  });

  describe('ce qui part vers le fournisseur', () => {
    it('les chiffres de l\'équipe, sans aucun nom, salaire, commentaire ni type d\'absence', async () => {
      await enable();
      const kossi = await member('employee', 'Kossi', 'Mensah');
      await declare(kossi, day(-1), '12:30', 'Chantier confidentiel');
      const type = (await t.get('/leave/types', owner)).body.items.find((x: { name: string }) => x.name === 'Maladie');
      const sick = await t.post('/leave/requests', owner, { employeeId: kossi.employeeId, typeId: type.id, start: day(3), end: day(10), comment: 'Opération du genou' });
      expect(sick.status).toBe(201);
      await t.http.post('/auth/confirm-password').set('Authorization', `Bearer ${owner.token}`).send({ password: PASSWORD });
      await t.post(`/payroll/compensations/${kossi.employeeId}`, owner, { type: 'monthly_salary', amount: '654321', effectiveFrom: `${day(-1).slice(0, 7)}-01` });

      ai.answer = '[P1] a déclaré 4 h 30. Pensez à P1.';
      const r = await ask(owner, 'Prépare un mot pour Kossi (kossi@demo.test, +228 90 11 22 33)');
      expect(r.status).toBe(200);
      expect(r.body).toMatchObject({ used: 1, limit: 10 });
      expect(r.body.messages.map((m: { role: string; text: string }) => [m.role, m.text])).toEqual([
        ['user', 'Prépare un mot pour Kossi (kossi@demo.test, +228 90 11 22 33)'],
        ['assistant', expect.stringMatching(/ a déclaré 4 h 30\. Pensez à /)]]);

      const sent = JSON.stringify(ai.sent[0]);
      for (const secret of ['Kossi', 'kossi', 'Mensah', 'Koffi', 'Amina', 'Atelier', '90 11', 'demo.test', '654321', 'Chantier', 'genou', 'Maladie', kossi.employeeId, owner.ctx.companyId]) {
        expect(sent).not.toContain(secret);
      }
      expect(facts()).toContain('Général 4 h 30');
      expect(facts()).toMatch(/- \[P\d\] : 4 h 30 \| 0 h 00 \| 1 \|/);
      expect(facts()).toMatch(new RegExp(`\\[P\\d\\] du ${day(3)} au ${day(10)}`));
      expect(facts()).toContain('1 déclaration(s) d\'heures à contrôler');
      expect(facts()).toContain(`- ${day(-1).slice(0, 7)} : 4 h 30, 1 déclaration(s) pas encore confirmée(s)`);
      expect(ai.sent[0]).toMatchObject({ model: '@cf/google/gemma-4-26b-a4b-it', max_completion_tokens: 700 });
    });

    it('un chef d\'équipe n\'obtient que son groupe, et rien sur les autres ni sur une autre entreprise', async () => {
      await enable();
      const [mine, outside] = [await member('employee', 'Yao', 'Agbeko'), await member('employee', 'Sena', 'Dosseh')];
      const leader = await t.addLeader(owner, [mine.employeeId]);
      await rename(leader.employeeId, 'Edem', 'Kpodo');
      await declare(mine, day(-1));
      await declare(outside, day(-1), '18:00');
      const other = await t.registerCompany();
      await enable(other);

      ai.answer = '[X1] ne fait pas partie de vos groupes.';
      const r = await ask(leader, 'Et sena ?');
      expect(r.body.messages[1].text).toBe('sena ne fait pas partie de vos groupes.'); // jamais son nom complet
      expect(facts()).toContain('voit les heures : 2.'); // Yao et lui-même
      expect(facts()).toContain('Général 4 h 00');
      expect(facts()).not.toContain('10 h 00');
      expect(ai.sent[0].messages.at(-1)!.content).toBe('Et [X1] ?');
      await ask(other);
      expect(facts()).toContain('voit les heures : 1.');
      expect(facts()).not.toContain('4 h 00');
    });

    it('les messages précédents sont renvoyés sans les noms, et la réponse suit la langue du téléphone', async () => {
      await enable();
      const kossi = await member('employee', 'Kossi', 'Mensah');
      ai.answer = 'Voyez avec [P1], [P2].';
      await ask(owner, 'Premier');
      const r = await t.post('/assistant/messages', owner, { text: 'Second' }).set('Accept-Language', 'en');
      expect(r.status).toBe(200);
      expect(ai.sent[1].messages.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'user']);
      expect(ai.sent[1].messages[2].content).toBe('Voyez avec [P1], [P2].');
      expect(ai.sent[1].messages[0].content).toContain('Réponds en anglais');
      expect(r.body.messages[1].text).toContain('Kossi Mensah');
      expect(kossi.employeeId).toBeDefined();
    });

    it('la liste à faire se calcule sans IA et suit les droits', async () => {
      const kossi = await member('employee', 'Kossi', 'Mensah');
      await declare(kossi, day(-1));
      expect((await state(owner)).todo).toMatchObject({ hoursToReview: 1, hoursToAnswer: 0, leaveToReview: 0 });
      const last = new Date(); last.setUTCDate(0);
      const date = last.toISOString().slice(0, 10);
      expect((await t.declareHours(owner, { employeeId: kossi.employeeId, reason: 'Oubli', date, start: '08:00', end: '12:00', breakMinutes: 0 })).status).toBe(201);
      expect((await state(owner)).todo.monthToClose).toBe(date.slice(0, 7));
      expect((await state(await t.addLeader(owner))).todo.monthToClose).toBeNull();
      expect(ai.sent).toHaveLength(0);
    });
  });

  describe('limites', () => {
    it('limite par personne, même avec des envois simultanés ; effacer ne rend pas de messages', async () => {
      await enable();
      await limit(3);
      const hr = await member('hr_manager', 'Efua', 'Tetteh');
      const all = await Promise.all(Array.from({ length: 6 }, () => ask(owner)));
      expect(all.map((r) => r.status).sort()).toEqual([200, 200, 200, 429, 429, 429]);
      expect((await t.del('/assistant/messages', owner)).status).toBe(204);
      expect(await state(owner)).toMatchObject({ used: 3, limit: 3, messages: [] });
      expect(code(await ask(owner))).toEqual([429, 'assistant_limit_reached']);
      expect((await ask(hr)).body).toMatchObject({ used: 1, limit: 3 });
      await asOwner('update platform.ai_usage set used_on = used_on - 1 where membership_id = $1', [owner.ctx.membershipId]); // le lendemain
      expect((await ask(owner)).body.used).toBe(1);
    });

    it('sans limite par personne si la formule le prévoit', async () => {
      await enable();
      await limit(null);
      expect((await ask(owner)).body).toMatchObject({ used: 1, limit: null });
    });

    it('fournisseur en panne ou quota gratuit épuisé : rien n\'est décompté ni enregistré', async () => {
      await enable();
      for (const [error, expected] of [
        [{ status: 500, body: '{"errors":[{"code":3043,"message":"x"}]}' }, [502, 'assistant_unavailable']],
        [{ status: 429, body: '{"errors":[{"code":3040,"message":"Capacity temporarily exceeded"}]}' }, [502, 'assistant_unavailable']],
        [{ status: 200, body: '{"choices":[{"message":{"content":null}}]}' }, [502, 'assistant_unavailable']],
        [{ status: 200, body: 'pas du json' }, [502, 'assistant_unavailable']],
        [{ status: 429, body: '{"errors":[{"code":3036,"message":"You have used up your daily free allocation"}]}' }, [503, 'assistant_exhausted']],
      ] as const) {
        ai.error = error;
        expect(code(await ask(owner))).toEqual(expected);
      }
      expect(await state(owner)).toMatchObject({ used: 0, messages: [] });
    });

    it('total du jour atteint pour toutes les entreprises : plus aucun appel', async () => {
      await enable();
      await ask(owner);
      const [{ messages }] = await asOwner<{ messages: number }>('select messages from platform.ai_daily_total order by used_on desc limit 1');
      await asOwner('update platform.ai_daily_total set messages = $1', [TOTAL]);
      expect(code(await ask(owner))).toEqual([503, 'assistant_exhausted']);
      await asOwner('update platform.ai_daily_total set messages = $1', [messages]);
      expect((await state(owner)).used).toBe(1);
      expect(ai.sent).toHaveLength(1);
      const [total] = await asOwner<{ i: string; o: string }>('select input_tokens as i, output_tokens as o from platform.ai_daily_total order by used_on desc limit 1');
      expect([Number(total.i) >= 900, Number(total.o) >= 40]).toEqual([true, true]);
    });

    it.each([[''], ['   '], ['x'.repeat(1001)], [undefined]])('question refusée', async (text) => {
      await enable();
      expect(code(await t.post('/assistant/messages', owner, { text }))).toEqual([400, 'validation_error']);
    });
  });

  describe('conversation', () => {
    it('visible de son auteur seulement, même en base ; effacée après 30 jours', async () => {
      await enable();
      const hr = await member('hr_manager', 'Efua', 'Tetteh');
      await ask(hr, 'Question des RH');
      expect((await state(owner)).messages).toEqual([]);
      const read = (s: Session) => t.db.withContext(s.ctx, async (trx) => (await sql`select content from platform.ai_message`.execute(trx)).rows.length);
      expect([await read(owner), await read(hr)]).toEqual([0, 2]);
      await t.del('/assistant/messages', owner);
      expect((await state(hr)).messages).toHaveLength(2);

      const purge = t.app.get(AssistantPurgeService);
      await purge.run();
      expect(await read(hr)).toBe(2);
      await asOwner(`update platform.ai_message set created_at = now() - interval '31 days' where company_id = $1`, [owner.ctx.companyId]);
      expect(await purge.run()).toBeGreaterThanOrEqual(2);
      expect(await read(hr)).toBe(0);
    });

    it('l\'API ne peut écrire ni les compteurs ni l\'activation, ni parler à la place d\'un autre', async () => {
      const hr = await member('hr_manager', 'Efua', 'Tetteh');
      const run = (q: ReturnType<typeof sql>) => t.db.withContext(owner.ctx, (trx) => q.execute(trx));
      await expect(run(sql`update platform.ai_usage set messages = 0`)).rejects.toThrow(/permission denied/);
      await expect(run(sql`select * from platform.ai_daily_total`)).rejects.toThrow(/permission denied/);
      await expect(run(sql`insert into platform.assistant_setting (company_id, enabled, updated_by_membership_id) values (${owner.ctx.companyId}, true, ${owner.ctx.membershipId})`)).rejects.toThrow(/permission denied/);
      await expect(run(sql`insert into platform.ai_conversation (company_id, membership_id) values (${owner.ctx.companyId}, ${hr.ctx.membershipId})`)).rejects.toThrow(/row-level security/);
    });
  });

  it('configuration : les deux variables Cloudflare vont ensemble, sans jamais montrer le jeton', () => {
    const kept = { ...process.env };
    try {
      process.env.CLOUDFLARE_ACCOUNT_ID = '';
      expect(loadEnv).toThrow('CLOUDFLARE_ACCOUNT_ID et CLOUDFLARE_AI_TOKEN vont ensemble.');
      process.env.CLOUDFLARE_ACCOUNT_ID = 'faux';
      expect(loadEnv).toThrow('CLOUDFLARE_ACCOUNT_ID invalide');
      process.env.CLOUDFLARE_ACCOUNT_ID = process.env.CLOUDFLARE_AI_TOKEN = '';
      expect(loadEnv().assistant).toBeUndefined();
    } finally { Object.assign(process.env, kept); }
  });
});
