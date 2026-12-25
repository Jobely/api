import { sql } from 'kysely';
import { NotificationPurgeService } from '../src/notifications/notification-purge.service';
import { PRIVACY_POLICY_VERSION } from '../src/legal/privacy-policy';
import { asOwner, createTestApp, PASSWORD, Session, TestApp, uniq } from './helpers';

type Member = Session & { employeeId: string };
interface Item { id: string; kind: string; read: boolean; count: number; person: { id: string } | null; subjectId: string | null; data: Record<string, unknown> }

const DAY = 86_400_000;
const iso = (d: number) => new Date(d).toISOString().slice(0, 10);
const today = Date.parse(iso(Date.now()));
const monday = iso(today + (28 + ((8 - new Date(today).getUTCDay()) % 7)) * DAY);
const now = new Date();
const month = iso(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)).slice(0, 7);
const before = iso(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 2, 1)).slice(0, 7);

describe('Notifications, lot 1 : dans l\'application (e2e)', () => {
  let t: TestApp;
  let owner: Session;
  let hr: Member;
  let kossi: Member;
  beforeAll(async () => { t = await createTestApp(); });
  beforeEach(async () => {
    owner = await t.registerCompany();
    hr = await t.addMember(owner, 'hr_manager');
    kossi = await t.addMember(owner, 'employee');
  });
  afterAll(async () => { await t.app.close(); });

  const put = (path: string, s: Session, body: object) => t.http.put(path).set('Authorization', `Bearer ${s.token}`).send(body);
  const inbox = async (s: Session, query = '') => {
    const r = await t.get(`/notifications${query}`, s);
    expect(r.status).toBe(200);
    return r.body as { unread: number; items: Item[]; nextCursor: string | null };
  };
  const kinds = async (s: Session) => (await inbox(s)).items.map((n) => n.kind);
  const unread = async (s: Session) => (await t.get('/notifications/unread', s)).body.unread;
  const declare = async (s: Session, body: object = {}) => {
    const r = await t.post('/time-entries', s, { date: iso(today - DAY), start: '08:00', end: '12:00', breakMinutes: 0, ...body });
    expect(r.status).toBe(201);
    return r.body as { id: string; version: number };
  };
  const manager = async (employeeId = kossi.employeeId): Promise<Member> => {
    const m = await t.addMember(owner, 'employee');
    expect((await put(`/employees/${employeeId}/manager`, owner, { managerId: m.employeeId })).status).toBe(200);
    return m;
  };
  const typeId = async (name: string) => (await t.get('/leave/types', kossi)).body.items.find((x: { name: string }) => x.name === name).id as string;
  const ask = async (s: Session, name = 'Congé payé', body: object = {}) => {
    const r = await t.post('/leave/requests', s, { typeId: await typeId(name), start: monday, end: monday, ...body });
    expect(r.status).toBe(201);
    return r.body.id as string;
  };

  describe('heures', () => {
    it('le responsable direct seul est prévenu, une seule fois tant qu\'il n\'a pas lu', async () => {
      const boss = await manager();
      const first = await declare(kossi);
      await declare(kossi, { start: '13:00', end: '17:00' });
      const mine = (await inbox(boss)).items.filter((n) => n.kind === 'hours.to_review');
      expect(mine).toMatchObject([{ count: 2, read: false, person: { id: kossi.employeeId }, data: { date: iso(today - DAY) } }]);
      expect(await kinds(owner)).toEqual([]);
      expect(await kinds(hr)).toEqual([]);
      expect(await kinds(kossi)).toEqual(['team.manager_changed']); // jamais pour ses propres actions

      const other = await t.addMember(owner, 'employee');
      await put(`/employees/${other.employeeId}/manager`, owner, { managerId: boss.employeeId });
      await declare(other);
      // Plusieurs personnes : aucune n'est nommée.
      expect((await inbox(boss)).items.find((n) => n.kind === 'hours.to_review')).toMatchObject({ count: 3, person: null });

      expect((await t.post(`/time-entries/${first.id}/confirm`, boss, { version: first.version })).status).toBe(200);
      expect((await inbox(boss)).items.find((n) => n.kind === 'hours.to_review')!.read).toBe(true); // il s'en occupe
      expect(await kinds(kossi)).toEqual(['team.manager_changed']); // une confirmation ne dérange pas
      await declare(kossi, { start: '18:00', end: '19:00' });
      expect((await inbox(boss)).items.filter((n) => n.kind === 'hours.to_review').map((n) => n.read)).toEqual([false, true]);
    });

    it('sans responsable : les RH et le propriétaire', async () => {
      await declare(kossi);
      expect(await kinds(owner)).toEqual(['hours.to_review']);
      expect(await kinds(hr)).toEqual(['hours.to_review']);
      const second = await t.addMember(owner, 'employee');
      await put(`/roles/employees/${second.employeeId}`, owner, { roles: ['hr_manager'] });
      await declare(second);
      expect(await kinds(second)).toEqual(['team.role_granted']); // pas pour ses propres heures
      expect((await inbox(hr)).items[0].count).toBe(2);
    });

    it('contestation puis réponse : chacun son tour, sans le motif', async () => {
      const e = await declare(kossi);
      expect((await t.post(`/time-entries/${e.id}/contest`, hr, { version: e.version, reason: 'MOTIF-SECRET' })).status).toBe(200);
      const [n] = (await inbox(kossi)).items;
      expect(n).toMatchObject({ kind: 'hours.disputed', subjectId: e.id, person: null, data: { date: iso(today - DAY) } });
      expect(JSON.stringify(n)).not.toContain('SECRET');
      expect((await t.post(`/time-entries/${e.id}/maintain`, kossi, { version: e.version, reason: 'Exact' })).status).toBe(200);
      expect(await unread(kossi)).toBe(0); // il a répondu
      expect(await unread(hr)).toBe(1);
    });

    it('saisies par un autre : le collaborateur est prévenu, pas l\'auteur', async () => {
      await declare(hr, { employeeId: kossi.employeeId, reason: 'Oubli' });
      expect(await kinds(kossi)).toEqual(['hours.entered_for_you']);
      expect(await kinds(hr)).toEqual([]);
      expect(await kinds(owner)).toEqual(['hours.to_review']); // les RH ne valident pas leur propre saisie
    });
  });

  describe('congés', () => {
    it('demande : décideurs prévenus ; décision : l\'intéressé, et plus rien à faire pour les autres', async () => {
      const id = await ask(kossi);
      expect((await inbox(owner)).items).toMatchObject([{ kind: 'leave.requested', subjectId: id, person: { id: kossi.employeeId }, data: { start: monday, end: monday } }]);
      expect((await t.post(`/leave/requests/${id}/approve`, hr, {})).status).toBe(200);
      expect(await kinds(kossi)).toEqual(['leave.approved']);
      expect([await unread(owner), await unread(hr)]).toEqual([0, 0]);
      expect((await t.post(`/leave/requests/${id}/cancel`, hr, { reason: 'MOTIF-SECRET' })).status).toBe(200);
      expect(await kinds(kossi)).toEqual(['leave.cancelled', 'leave.approved']);
      expect(JSON.stringify(await inbox(kossi))).not.toContain('SECRET');
    });

    it('refus, retrait, saisie pour un autre', async () => {
      const refused = await ask(kossi);
      await t.post(`/leave/requests/${refused}/reject`, hr, { reason: 'Trop d\'absents' });
      const withdrawn = await ask(kossi);
      await t.post(`/leave/requests/${withdrawn}/cancel`, kossi, {});
      expect(await kinds(hr)).toEqual(['leave.withdrawn', 'leave.requested', 'leave.requested']);
      expect(await unread(hr)).toBe(1);
      await ask(hr, 'Congé payé', { employeeId: kossi.employeeId, comment: 'Demandé par téléphone' });
      expect(await kinds(kossi)).toEqual(['leave.entered_for_you', 'leave.rejected']);
    });

    it('maladie : le responsable apprend l\'absence, jamais sa raison', async () => {
      const boss = await manager();
      const types = (await t.get('/leave/types', kossi)).body.items as { id: string; name: string; needsApproval: boolean }[];
      const sick = types.find((x) => !x.needsApproval)!;
      await ask(kossi, sick.name, { start: iso(today), end: iso(today), comment: 'RAISON-SECRETE' });
      const n = (await inbox(boss)).items[0];
      expect(n).toMatchObject({ kind: 'leave.declared', person: { id: kossi.employeeId } });
      expect(JSON.stringify(n)).not.toContain(sick.name);
      expect(JSON.stringify(n)).not.toContain('SECRETE');
    });
  });

  it('paie : prête, validée, versée ; un versement annulé disparaît ; aucun montant', async () => {
    const finance = await t.addMember(owner, 'finance_manager');
    const payroll = await t.addMember(owner, 'payroll_manager');
    for (const s of [owner, finance]) await t.post('/auth/confirm-password', s, { password: PASSWORD });
    expect((await t.post(`/payroll/compensations/${kossi.employeeId}`, owner, { type: 'monthly_salary', amount: '151357', effectiveFrom: `${before}-01` })).status).toBe(201);
    const send = async (action: string, s: Session) => {
      const { version } = (await t.get(`/payroll/months/${month}`, s)).body.items[0];
      expect((await t.post(`/payroll/months/${month}/${action}`, s, { items: [{ employeeId: kossi.employeeId, version }] })).status).toBe(200);
    };
    await send('prepare', payroll);
    await send('prepare', payroll);
    expect((await inbox(finance)).items).toMatchObject([{ kind: 'pay.prepared', count: 2, data: { month } }]);
    expect(await kinds(owner)).toEqual(['pay.prepared']);
    expect(await kinds(hr)).toEqual([]);
    await send('validate', finance);
    expect(await unread(finance)).toBe(0);
    const paid = await t.post(`/payroll/months/${month}/payouts`, owner, {
      items: [{ employeeId: kossi.employeeId, remaining: '151357', amount: '151357' }], paidOn: iso(today), method: 'cash' });
    expect(paid.status).toBe(200);
    const mine = await inbox(kossi);
    expect(mine.items).toMatchObject([{ kind: 'pay.payout', data: { month } }, { kind: 'pay.validated', data: { month } }]);
    expect(JSON.stringify(mine)).not.toContain('151357');
    expect((await t.post(`/payroll/months/${month}/employees/${kossi.employeeId}/payouts/${mine.items[0].subjectId}/cancel`, owner, { reason: 'Erreur' })).status).toBe(200);
    expect(await kinds(kossi)).toEqual(['pay.validated']);
  });

  it('équipe : responsable, responsabilités, invitation acceptée', async () => {
    const boss = await manager();
    expect((await inbox(kossi)).items).toMatchObject([{ kind: 'team.manager_changed', person: { id: boss.employeeId } }]);
    expect((await inbox(boss)).items).toMatchObject([{ kind: 'team.member_assigned', person: { id: kossi.employeeId } }]);
    expect((await put(`/roles/employees/${kossi.employeeId}`, owner, { roles: ['hr_manager'] })).status).toBe(200);
    expect((await inbox(kossi)).items[0]).toMatchObject({ kind: 'team.role_granted', data: { roles: ['hr_manager'] } });
    expect((await put(`/roles/employees/${kossi.employeeId}`, owner, { roles: [] })).status).toBe(200);
    expect(await kinds(kossi)).toHaveLength(2);

    const id = await t.addEmployee(owner);
    const invited = await t.post(`/employees/${id}/invitation`, owner, { delivery: 'link', email: `invite${uniq()}@demo.test` });
    const token = new URL(invited.body.link).hash.replace('#token=', '');
    const accepted = await t.http.post('/invitations/accept').send({ token, password: PASSWORD, privacyPolicyVersion: PRIVACY_POLICY_VERSION });
    expect(accepted.status).toBe(200);
    expect((await inbox(owner)).items[0]).toMatchObject({ kind: 'team.invitation_accepted', person: { id } });
    expect((await inbox(hr)).items[0].kind).toBe('team.invitation_accepted');
    expect(await kinds(t.session(accepted.body.accessToken))).toEqual([]);
  });

  describe('lire', () => {
    it('une par une, puis tout jusqu\'à la dernière affichée ; pages et filtre', async () => {
      for (let i = 0; i < 3; i++) await ask(kossi, 'Congé payé', { start: iso(Date.parse(monday) + i * DAY), end: iso(Date.parse(monday) + i * DAY) });
      const page = await inbox(hr, '?limit=2');
      expect(page).toMatchObject({ unread: 3, items: [{}, {}], nextCursor: page.items[1].id });
      const rest = await inbox(hr, `?limit=2&cursor=${page.nextCursor}`);
      expect(rest.items).toHaveLength(1);
      expect(rest.nextCursor).toBeNull();

      expect((await t.post(`/notifications/${page.items[1].id}/read`, hr)).body).toEqual({ unread: 2 });
      expect((await t.post(`/notifications/${page.items[1].id}/read`, hr)).body).toEqual({ unread: 2 });
      expect((await inbox(hr, '?unread=true')).items.map((n) => n.id)).toEqual([page.items[0].id, rest.items[0].id]);
      // Celle arrivée après l'affichage reste non lue.
      expect((await t.post('/notifications/read-all', hr, { lastId: page.items[1].id })).body).toEqual({ unread: 1 });
      expect((await t.post('/notifications/read-all', hr, { lastId: page.items[0].id })).body).toEqual({ unread: 0 });
      expect(await unread(owner)).toBe(3); // chacun les siennes
    });

    it('celles d\'un collègue ou d\'une autre entreprise sont invisibles', async () => {
      await ask(kossi);
      const [n] = (await inbox(hr)).items;
      const stranger = await t.registerCompany();
      for (const s of [kossi, owner, stranger]) {
        expect((await t.post(`/notifications/${n.id}/read`, s)).status).toBe(404);
        await t.post('/notifications/read-all', s, { lastId: n.id });
      }
      expect(await unread(hr)).toBe(1);
      expect(await unread(owner)).toBe(1);
      expect(await kinds(stranger)).toEqual([]);
      expect((await t.http.get('/notifications')).status).toBe(401);
      for (const q of ['?limit=0', '?limit=101', '?cursor=x', '?unread=peut-etre']) expect((await t.get(`/notifications${q}`, hr)).status).toBe(400);
    });

    it('bloquées comme le reste sans abonnement actif', async () => {
      await t.setSubscription(owner, 'trialing', new Date(Date.now() - DAY));
      expect((await t.get('/notifications', kossi)).status).toBe(402);
    });
  });

  it('en base : lecture et marquage des siennes seulement ; aucun contenu imprévu ; aucune autre entreprise', async () => {
    await ask(kossi);
    const run = (s: Session, q: ReturnType<typeof sql>) => t.db.withContext(s.ctx, (trx) => q.execute(trx));
    expect((await run(kossi, sql`select 1 from platform.notification`)).rows).toHaveLength(0);
    const insert = sql`insert into platform.notification (company_id, membership_id, kind) values (${owner.ctx.companyId}, ${kossi.ctx.membershipId}, 'pay.validated')`;
    for (const q of [insert, sql`delete from platform.notification`, sql`update platform.notification set payload = '{}'`,
      sql`select platform.add_notifications(${owner.ctx.companyId}, null, array[${kossi.ctx.membershipId}]::uuid[], 'pay.validated', null, null, '{}', null)`,
      sql`select platform.purge_notifications()`]) await expect(run(owner, q)).rejects.toThrow(/permission denied/);
    const send = (to: string, payload: string) => sql`select platform.notify(array[${to}]::uuid[], 'pay.validated', null, null, ${payload}::jsonb, null)`;
    for (const bad of ['{"amount":"5"}', '{"reason":"x"}', '{"total":"5"}']) await expect(run(owner, send(kossi.ctx.membershipId, bad))).rejects.toThrow(/check constraint/);
    const stranger = await t.registerCompany();
    await run(owner, send(stranger.ctx.membershipId, '{}'));
    expect(await kinds(stranger)).toEqual([]);
    expect((await run(stranger, sql<{ r: string[] }>`select platform.reviewers_of(${kossi.employeeId}, 'leave.review') as r`)).rows).toEqual([{ r: [] }]);
  });

  it('conservation : 90 jours une fois lue, un an sinon', async () => {
    for (let i = 0; i < 4; i++) await ask(kossi, 'Congé payé', { start: iso(Date.parse(monday) + i * DAY), end: iso(Date.parse(monday) + i * DAY) });
    const ids = (await inbox(hr)).items.map((n) => n.id);
    const age = (id: string, created: number, read: number | null) => asOwner(
      'update platform.notification set created_at = now() - make_interval(days => $2::int), read_at = now() - make_interval(days => $3::int) where id = $1', [id, created, read]);
    await age(ids[0], 100, 91);
    await age(ids[1], 100, 80);
    await age(ids[2], 300, null);
    await age(ids[3], 366, null);
    expect(await t.app.get(NotificationPurgeService).run()).toBeGreaterThanOrEqual(2);
    expect((await inbox(hr)).items.map((n) => n.id)).toEqual([ids[1], ids[2]]);
  });
});
