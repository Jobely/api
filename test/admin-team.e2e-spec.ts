process.env.ADMIN_ENCRYPTION_KEY ??= Buffer.alloc(32, 7).toString('base64');
import { sql } from 'kysely';
import type { AdminRole } from '../src/admin/admin-rights';
import { createAdmin, signedAdmin, TestAdmin } from './admin-account';
import { asOwner, createTestApp, TestApp, uniq } from './helpers';

const ROLES = ['owner', 'manager', 'support', 'viewer'] as const;
const NOBODY = '00000000-0000-4000-8000-000000000000';
interface Entry { id: string; at: string; action: string; outcome: string; actor: string | null; about: string | null; category: string | null; details: object }

describe('Équipe admin : rôles et journal', () => {
  let t: TestApp;
  const team = {} as Record<AdminRole, TestAdmin>;

  const result = (r: { status: number; body: { code?: string } }) => [r.status, r.body.code];
  const call = (who: TestAdmin, method: 'get' | 'post' | 'patch' | 'put' | 'delete', path: string, body?: object) =>
    t.http[method](`/admin${path}`).set('Authorization', `Bearer ${who.token}`).send(body);
  const member = (name: string, role: AdminRole) => signedAdmin(t, `${name}${uniq()}@demo.test`, role);
  const row = async (who: TestAdmin) => (await asOwner<{ role: string; status: string }>('select role, status from platform.admin_account where id = $1', [who.id]))[0];
  const journal = async (query = '', who = team.owner) => (await call(who, 'get', `/audit${query}`)).body as { items: Entry[]; nextCursor: string | null };

  beforeAll(async () => {
    t = await createTestApp();
    await Promise.all(ROLES.map(async (role) => { team[role] = await member(role, role); }));
  });
  afterAll(async () => { await t.app.close(); });

  it('chacun sait qui il est et ce que son rôle permet', async () => {
    const rights = async (role: AdminRole) => (await call(team[role], 'get', '/auth/me')).body;
    const owner = await rights('owner');
    expect(owner).toEqual({ id: team.owner.id, email: team.owner.email, role: 'owner', rights: ['catalog', 'payments', 'support', 'journal', 'team'], sessionExpiresAt: expect.any(String) });
    expect((new Date(owner.sessionExpiresAt).getTime() - Date.now()) / 3_600_000).toBeCloseTo(8, 0);
    expect((await rights('manager')).rights).toEqual(['catalog', 'payments', 'support', 'journal']);
    expect((await rights('support')).rights).toEqual(['support']);
    expect((await rights('viewer')).rights).toEqual([]);
  });

  /** Requêtes sans effet : celui qui a le droit reçoit un refus de contenu, jamais 403. */
  it.each([
    ['get', '/plans', ROLES], ['get', '/settings', ROLES], ['get', '/payments/review', ROLES], ['get', '/assistant/usage', ROLES], ['get', '/overview', ROLES], ['get', '/companies', ROLES],
    ['get', '/team', ['owner', 'manager']], ['get', '/audit', ['owner', 'manager']],
    ['post', '/plans', ['owner', 'manager']], ['patch', `/plans/${NOBODY}`, ['owner', 'manager']], ['put', `/plans/${NOBODY}/entitlements/max_employees`, ['owner', 'manager']],
    ['delete', `/plans/${NOBODY}/entitlements/max_employees`, ['owner', 'manager']], ['put', `/plans/${NOBODY}/prices`, ['owner', 'manager']], ['delete', `/plans/${NOBODY}/prices/${NOBODY}`, ['owner', 'manager']],
    ['post', '/regions', ['owner', 'manager']], ['patch', `/regions/${NOBODY}`, ['owner', 'manager']], ['patch', '/settings', ['owner', 'manager']],
    ['post', `/payments/review/${NOBODY}/close`, ['owner', 'manager']], ['post', '/accounts/mfa-reset', ['owner', 'manager', 'support']], ['patch', `/team/${NOBODY}`, ['owner']],
  ] as const)('%s %s : %j', async (method, path, allowed) => {
    for (const role of ROLES) {
      const r = await call(team[role], method, path, {});
      if ((allowed as readonly string[]).includes(role)) expect([role, r.status < 500 && r.status !== 403]).toEqual([role, true]);
      else expect([role, ...result(r)]).toEqual([role, 403, 'permission_denied']);
    }
  });

  it('un refus est gardé dans le journal', async () => {
    await call(team.viewer, 'patch', '/settings', { trialDays: 5 });
    const [last] = (await journal(`?adminId=${team.viewer.id}`)).items;
    expect(last).toMatchObject({ action: 'admin.access.denied', outcome: 'denied', category: 'access', actor: team.viewer.email, details: { right: 'catalog' } });
  });

  describe('membres', () => {
    it('la liste donne le rôle et l\'état, jamais un secret', async () => {
      const { items } = (await call(team.manager, 'get', '/team')).body;
      expect(items.find((m: { id: string }) => m.id === team.support.id)).toEqual({
        id: team.support.id, email: team.support.email, role: 'support', status: 'active', lastLoginAt: expect.any(String), createdAt: expect.any(String),
      });
    });
    it('un changement de rôle agit sur la session déjà ouverte, et figure au journal', async () => {
      const m = await member('promu', 'viewer');
      expect((await call(m, 'post', '/plans', {})).status).toBe(403);
      expect((await call(team.owner, 'patch', `/team/${m.id}`, { role: 'manager' })).status).toBe(204);
      expect(result(await call(m, 'post', '/plans', {}))).toEqual([400, 'validation_error']);
      expect((await journal('?category=team')).items[0]).toMatchObject({ action: 'admin.role_changed', actor: team.owner.email, about: m.email, details: { role: 'manager' } });
    });
    it('désactiver ferme les sessions ; réactiver ne les rouvre pas', async () => {
      const m = await member('parti', 'support');
      expect((await call(team.owner, 'patch', `/team/${m.id}`, { status: 'disabled' })).status).toBe(204);
      expect(result(await call(m, 'get', '/plans'))).toEqual([401, 'session_revoked']);
      expect((await call(team.owner, 'patch', `/team/${m.id}`, { status: 'active' })).status).toBe(204);
      expect(await row(m)).toEqual({ role: 'support', status: 'active' });
      expect((await call(m, 'get', '/plans')).status).toBe(401);
      expect((await journal('?category=team')).items.slice(0, 2).map((e) => [e.action, e.about])).toEqual([['admin.enabled', m.email], ['admin.disabled', m.email]]);
    });
    it('redonner la même valeur ne remplit pas le journal', async () => {
      const m = await member('pareil', 'viewer');
      const before = (await journal('?category=team')).items[0].id;
      expect((await call(team.owner, 'patch', `/team/${m.id}`, { role: 'viewer', status: 'active' })).status).toBe(204);
      expect((await journal('?category=team')).items[0].id).toBe(before);
    });
    it('refus : son propre compte, un inconnu, une valeur fausse, rien à changer', async () => {
      expect(result(await call(team.owner, 'patch', `/team/${team.owner.id}`, { role: 'viewer' }))).toEqual([409, 'own_admin_account']);
      expect(result(await call(team.owner, 'patch', `/team/${NOBODY}`, { role: 'viewer' }))).toEqual([404, 'not_found']);
      for (const body of [{}, { role: 'admin' }, { role: null }, { status: 'locked' }, { email: 'x@y.z' }]) expect(result(await call(team.owner, 'patch', `/team/${team.viewer.id}`, body))).toEqual([400, 'validation_error']);
      expect(await row(team.owner)).toEqual({ role: 'owner', status: 'active' });
    });
    it('deux « owner » qui se retirent leurs droits au même instant : il en reste toujours un', async () => {
      for (let i = 0; i < 3; i++) {
        const [a, b] = await Promise.all([member('a', 'owner'), member('b', 'owner')]);
        const rs = await Promise.all([call(a, 'patch', `/team/${b.id}`, { role: 'viewer' }), call(b, 'patch', `/team/${a.id}`, { role: 'viewer' })]);
        expect(rs.map((r) => r.status).sort()).toEqual([204, 403]);
        expect([(await row(a)).role, (await row(b)).role].sort()).toEqual(['owner', 'viewer']);
        await asOwner("update platform.admin_account set status = 'disabled' where id = any($1)", [[a.id, b.id]]);
      }
    });
  });

  describe('journal', () => {
    it('dit qui, quoi et sur quoi ; filtres et pages sans trou ni doublon', async () => {
      const name = `Formule ${uniq()}`;
      const { body: plan } = await call(team.manager, 'post', '/plans', { code: `p${uniq()}`, name });
      await call(team.manager, 'put', `/plans/${plan.id}/entitlements/max_employees`, { value: 7 });
      const { items } = await journal(`?category=catalog&adminId=${team.manager.id}`);
      expect(items.slice(0, 2)).toMatchObject([
        { action: 'admin.plan.entitlement_set', about: name, actor: team.manager.email, category: 'catalog', outcome: 'success', details: { key: 'max_employees', value: '7' } },
        { action: 'admin.plan.created', about: name, details: { code: plan.code } },
      ]);
      expect((await journal('?category=payments')).items.every((e) => e.category === 'payments')).toBe(true);

      const all = (await journal('?limit=100')).items.map((e) => e.id);
      const paged: string[] = [];
      let next: string | null = '';
      while (next !== null && paged.length < all.length) {
        const page = await journal(`?limit=7${next ? `&cursor=${next}` : ''}`);
        paged.push(...page.items.map((e) => e.id));
        next = page.nextCursor;
      }
      expect(paged.slice(0, all.length)).toEqual(all);
      expect(new Set(paged).size).toBe(paged.length);
    });
    it('ne montre rien de ce que fait une entreprise, ni un détail non prévu', async () => {
      const c = await t.registerCompany();
      expect((await asOwner('select 1 from audit.audit_log where company_id = $1', [c.ctx.companyId])).length).toBeGreaterThan(0);
      await asOwner("insert into audit.audit_log (actor_user_id, action, details) values ($1, 'admin.nouveau.cas', '{\"interne\":\"x\",\"reason\":\"y\"}')", [team.owner.id]);
      const { items } = await journal('?limit=100');
      expect(items[0]).toMatchObject({ action: 'admin.nouveau.cas', category: null, details: { reason: 'y' } });
      expect(JSON.stringify(items)).not.toContain('interne');
      expect(items.every((e) => e.action.startsWith('admin.'))).toBe(true);
      expect(JSON.stringify(items)).not.toContain(c.ctx.companyId);
    });
    it.each(['?category=x', '?cursor=abc', '?limit=0', '?limit=101', '?adminId=x', '?inconnu=1'])('%s est refusé', async (query) => {
      expect(result(await call(team.owner, 'get', `/audit${query}`))).toEqual([400, 'validation_error']);
    });
  });

  it('la base refuse au rôle admin d\'écrire un rôle ou un état sans passer par la fonction, et à l\'API de l\'appeler', async () => {
    const denied = (q: Promise<unknown>) => expect(q).rejects.toMatchObject({ code: '42501' });
    await denied(t.db.withAdmin((trx) => sql`update platform.admin_account set role = 'owner'`.execute(trx)));
    await denied(t.db.withAdmin((trx) => sql`update platform.admin_account set status = 'active'`.execute(trx)));
    const c = await t.registerCompany();
    await denied(t.db.withContext(c.ctx, (trx) => sql`select platform.admin_update_member(${team.owner.id}, ${team.viewer.id}, 'owner', null)`.execute(trx)));
  });

  describe('commande create-admin', () => {
    it('sans rôle : lecture seule dès qu\'il existe un « owner » ; --reset garde le rôle, --role le change', async () => {
      const e = `cmd${uniq()}@demo.test`;
      const role = async () => (await asOwner<{ role: string }>('select role from platform.admin_account where email = $1', [e]))[0].role;
      expect((await createAdmin([e])).output).toContain('Rôle : viewer.');
      expect(await role()).toBe('viewer');
      expect((await createAdmin([e, '--reset', '--role=support'])).code).toBe(0);
      expect(await role()).toBe('support');
      expect((await createAdmin([e, '--reset'])).code).toBe(0);
      expect(await role()).toBe('support');
      expect((await createAdmin([e, '--role=chef'])).code).toBe(1);
      expect((await createAdmin([e, '--disable', '--role=owner'])).code).toBe(1);
      expect(await role()).toBe('support');
    });
    it('sans aucun « owner » actif, le premier compte créé le devient', async () => {
      const owners = await asOwner<{ id: string }>("update platform.admin_account set status = 'disabled' where role = 'owner' and status = 'active' returning id");
      try {
        const e = `premier${uniq()}@demo.test`;
        expect((await createAdmin([e])).output).toContain('Rôle : owner.');
        await asOwner("update platform.admin_account set status = 'disabled' where email = $1", [e]);
      } finally {
        await asOwner("update platform.admin_account set status = 'active' where id = any($1)", [owners.map((o) => o.id)]);
      }
    });
  });
});
