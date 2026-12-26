process.env.ADMIN_ENCRYPTION_KEY ??= Buffer.alloc(32, 7).toString('base64');

import { randomUUID } from 'crypto';
import { asOwner, createTestApp, PASSWORD, Session, TestApp } from './helpers';

type Answer = { status: number; body: { code?: string }; text: string };
type Method = 'get' | 'post' | 'put' | 'patch' | 'delete';

/** Routes ouvertes à tous. En ajouter une est une décision : ce test échoue tant qu'elle n'est pas écrite ici. */
const PUBLIC = [
  'GET /health', 'GET /legal/privacy-policy', 'GET /legal/terms', 'GET /reference/contact', 'GET /reference/countries',
  'POST /auth/register-company', 'POST /auth/login', 'POST /auth/refresh', 'POST /auth/password-reset', 'POST /auth/password-reset/verify', 'POST /auth/password-reset/complete',
  'POST /auth/delete-account', // adresse, mot de passe et code exigés
  'POST /invitations/preview', 'POST /invitations/accept', 'POST /invitations/confirm', // un jeton d'invitation est exigé
  'POST /admin/auth/login',
  'POST /payments/webhooks/:provider', // signature exigée
  'GET /payments/test/:id', 'POST /payments/test/:id/:outcome', // prestataire de test, interdit en production
];

/** Ce qu'un simple employé peut appeler : son compte, ses heures, ses absences, sa paie, l'annuaire limité à lui-même. Le reste lui est refusé. */
const EMPLOYEE = [
  'POST /auth/logout', 'POST /auth/confirm-password', 'POST /auth/change-password',
  'GET /me', 'GET /me/deletion', 'POST /me/deletion', 'DELETE /me/deletion', 'POST /me/email/code', 'POST /me/email/verify', 'POST /me/mfa/setup', 'POST /me/mfa/confirm', 'POST /me/mfa/disable', 'POST /me/mfa/recovery-codes',
  'GET /me/devices', 'DELETE /me/devices', 'DELETE /me/devices/:id', 'GET /me/export', 'GET /me/data-requests', 'POST /me/data-requests', 'POST /me/data-requests/:id/withdraw',
  'PUT /security', // réservé au propriétaire : vérifié dans le service, après le contenu (security.e2e-spec)
  'GET /employees', 'GET /employees/:id',
  'GET /time-entries', 'GET /time-entries/todo', 'GET /time-entries/:id', 'POST /time-entries', 'PUT /time-entries/:id', 'POST /time-entries/:id/cancel', 'POST /time-entries/:id/maintain',
  'GET /work-categories',
  'GET /leave/holidays', 'GET /leave/balances', 'GET /leave/types', 'POST /leave/requests/preview', 'POST /leave/requests', 'GET /leave/requests', 'GET /leave/requests/:id', 'POST /leave/requests/:id/cancel',
  'GET /payroll/mine', 'GET /payroll/mine/:month', 'GET /payroll/mine/:month/recap',
  'GET /notifications', 'GET /notifications/unread', 'GET /notifications/preferences', 'PUT /notifications/preferences', 'PUT /notifications/device', 'POST /notifications/read-all', 'POST /notifications/:id/read',
];

/** Présent dans tous les noms de l'entreprise visée : ne doit jamais apparaître dans une réponse faite à une autre. */
const MARK = 'Cramoisi';

const monthOf = (offset: number) => {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offset, 1)).toISOString().slice(0, 7);
};
const dayOf = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

describe('Toutes les routes de l\'API', () => {
  let t: TestApp;
  let routes: string[];

  beforeAll(async () => {
    t = await createTestApp();
    const layers = t.app.getHttpAdapter().getInstance().router.stack as { route?: { path: string; methods: Record<string, boolean> } }[];
    routes = layers.flatMap(({ route }) => (route ? Object.keys(route.methods).map((m) => `${m.toUpperCase()} ${route.path}`) : []))
      .filter((r) => !/^GET \/docs/.test(r)); // documentation, absente en production
  });
  afterAll(async () => { await t.app.close(); });

  const call = async (route: string, token?: string, params: Record<string, string> = {}, body?: object): Promise<Answer> => {
    const [method, pattern] = route.split(' ');
    const values: Record<string, string> = { month: monthOf(-1), year: '2025', key: `comp-${randomUUID()}`, outcome: 'succeeded', provider: 'test', ...params };
    const path = pattern.replace(/:(\w+)/g, (_, name: string) => values[name] ?? randomUUID());
    const r = t.http[method.toLowerCase() as Method](path);
    if (token) r.set('Authorization', `Bearer ${token}`);
    return method === 'GET' ? r : r.send(body ?? {});
  };
  const each = async (list: string[], token: string | undefined, params: Record<string, string> = {}) => {
    const answers: Record<string, string> = {};
    for (const route of list) {
      const r = await call(route, token, params);
      answers[route] = `${r.status} ${r.body.code ?? ''}`.trim();
    }
    return answers;
  };
  const all = (list: string[], answer: string) => Object.fromEntries(list.map((r) => [r, answer]));

  it('les listes ci-dessus sont à jour', () => {
    expect(routes.length).toBeGreaterThan(150);
    expect([...PUBLIC, ...EMPLOYEE].filter((r) => !routes.includes(r))).toEqual([]);
  });

  it('sans jeton, tout est refusé sauf les routes publiques', async () => {
    const closed = routes.filter((r) => !PUBLIC.includes(r));
    expect(await each(closed, undefined)).toEqual(all(closed, '401 invalid_token'));
  });

  it('un compte d\'entreprise, même propriétaire, n\'entre pas dans l\'administration de Jobely', async () => {
    const owner = await t.registerCompany();
    const admin = routes.filter((r) => / \/admin\//.test(r) && !PUBLIC.includes(r));
    expect(admin.length).toBeGreaterThan(15);
    expect(await each(admin, owner.token)).toEqual(all(admin, '401 session_revoked'));
  });

  it('un simple employé est refusé partout ailleurs que sur ses propres routes ; un RH n\'approche pas des salaires', async () => {
    const owner = await t.registerCompany();
    const [employee, hr] = [await t.addMember(owner, 'employee'), await t.addMember(owner, 'hr_manager')];
    const refused = routes.filter((r) => !/ \/admin\//.test(r) && !PUBLIC.includes(r) && !EMPLOYEE.includes(r));
    expect(await each(refused, employee.token)).toEqual(all(refused, '403 permission_denied'));

    const secret = routes.filter((r) => / \/(payroll|roles|subscription)\b/.test(r));
    expect(secret.length).toBeGreaterThan(35);
    expect(await each(secret, hr.token)).toEqual(all(secret, '403 permission_denied'));
  });

  // -------------------------------------------------------- entre entreprises
  interface Attack {
    route: string; params?: Record<string, string>; query?: string; body?: object;
    /** Qui, dans l'entreprise visée, a le droit de le faire (par défaut le propriétaire) : la même demande doit alors aboutir. */
    by?: Session;
    /** Réponse de la contre-épreuve quand la demande ne peut pas aboutir, même là. */
    answer?: number;
    /** Réponse vide admise au lieu d'un refus. */
    empty?: true;
    /** Sans contre-épreuve : la demande mélange deux entreprises. */
    only?: 'intruder';
  }

  it('le propriétaire d\'une entreprise n\'atteint rien d\'une autre, même en connaissant les identifiants', async () => {
    const victim = await buildCompany(t);
    const intruder = await t.registerCompany();
    await t.post('/auth/confirm-password', intruder, { password: PASSWORD });
    const [ownCategory, ownType, own] = [
      (await t.get('/work-categories', intruder)).body.items[0].id as string,
      (await t.get('/leave/settings', intruder)).body.types.find((x: { requiresBalance: boolean }) => x.requiresBalance).id as string,
      (await t.get('/employees', intruder)).body.items[0].id as string,
    ];
    const { ids, owner, staff } = victim;
    const attacks = attacksOn(ids, staff, { ownCategory, ownType, own });

    // Toute route qui prend un identifiant est attaquée.
    const withId = routes.filter((r) => /:(id|employeeId)\b/.test(r) && !/ \/(admin|payments)\//.test(r));
    expect(withId.filter((r) => !attacks.some((a) => a.route === r))).toEqual([]);

    const before = await snapshot(owner);
    const run = (a: Attack, token: string) => call(a.route + (a.query ? `?${a.query}` : ''), token, a.params, a.body);
    const breaches: string[] = [];
    for (const a of attacks) {
      const r = await run(a, intruder.token);
      const refused = a.empty ? r.status === 200 : [400, 404, 409].includes(r.status) && !malformed(r);
      if (!refused || r.text.includes(MARK)) breaches.push(`${a.route} → ${r.status} ${r.text.slice(0, 200)}`);
    }
    expect(breaches).toEqual([]);
    expect(await snapshot(owner)).toEqual(before);

    // Contre-épreuve : les mêmes demandes aboutissent chez qui en a le droit. Sans elle, une demande mal écrite passerait pour un refus.
    const failures: string[] = [];
    for (const a of attacks.filter((x) => !x.only)) {
      const r = await run(a, (a.by ?? owner).token);
      if (a.answer ? r.status !== a.answer : r.status >= 300) failures.push(`${a.route} → ${r.status} ${r.text.slice(0, 200)}`);
    }
    expect(failures).toEqual([]);
  }, 60_000);

  /** Refusée pour sa forme : la demande n'a pas atteint le contrôle qu'on veut éprouver. */
  const malformed = (r: Answer) => r.body.code === 'validation_error'
    && !(r.body as { fields?: { rules: string[] }[] }).fields?.every((f) => ['exists', 'categoryNotOffered', 'unknownEmployee'].includes(f.rules[0]));

  function attacksOn(ids: Ids, staff: Session, mine: { ownCategory: string; ownType: string; own: string }): Attack[] {
    const id = (value: string) => ({ params: { id: value } });
    const hours = { date: dayOf(-3), start: '08:00', end: '12:00' };
    const absence = { start: dayOf(90), end: dayOf(91) };
    const range = `from=${monthOf(-1)}&to=${monthOf(0)}`;
    const save = { name: `${MARK} bis`, memberIds: [ids.staff], leaderIds: [ids.staff] };
    const contribution = { name: 'Caisse', mode: 'percent', employee: '4', types: ['monthly_salary'], includeBonuses: false, excluded: [] as string[], from: monthOf(-1) };
    const reminders = { hours: 'daily', reviewAfterDays: 3, closeDay: 5, sendHour: 9, excluded: [ids.staff] };
    const sheet = (employeeId: string, more: object = {}) => ({ params: { employeeId, ...more } });
    const seen = (employeeId: string) => ({ body: { items: [{ employeeId, version: ids.version }] } });
    return [
      // Identifiant dans l'adresse
      { route: 'GET /employees/:id', ...id(ids.staff) },
      { route: 'PATCH /employees/:id', ...id(ids.staff), body: { jobTitle: 'Autre' } },
      { route: 'GET /employees/:id/departure', ...id(ids.staff) },
      { route: 'POST /employees/:id/invitation', ...id(ids.noAccount), body: { delivery: 'link', email: `invite${randomUUID()}@demo.test` } },
      { route: 'DELETE /employees/:id/invitation', ...id(ids.noAccount) },
      { route: 'POST /security/employees/:id/mfa-reset', ...id(ids.staff), answer: 409 }, // rien à retirer : non activée
      { route: 'DELETE /me/devices/:id', ...id(ids.device), by: staff },
      { route: 'POST /notifications/:id/read', ...id(ids.notification), by: staff },
      { route: 'POST /me/data-requests/:id/withdraw', ...id(ids.dataRequests[0]), by: staff },
      { route: 'POST /data-requests/:id/accept', ...id(ids.dataRequests[1]) },
      { route: 'POST /data-requests/:id/refuse', ...id(ids.dataRequests[2]), body: { answer: 'Non' } },
      { route: 'GET /time-entries/:id', ...id(ids.entry) },
      { route: 'PUT /time-entries/:id', ...id(ids.entry), body: { ...hours, version: 1, reason: 'Erreur', categoryIds: [ids.category] } },
      { route: 'POST /time-entries/:id/contest', ...id(ids.entry), body: { version: 2, reason: 'Désaccord' } },
      { route: 'POST /time-entries/:id/maintain', ...id(ids.entry), body: { version: 2, reason: 'Exact' } },
      { route: 'POST /time-entries/:id/confirm', ...id(ids.entry), body: { version: 2 } },
      { route: 'POST /time-entries/:id/request-correction', ...id(ids.entry), body: { version: 2, reason: 'À revoir' } },
      { route: 'POST /time-entries/:id/cancel', ...id(ids.entry), body: { version: 2, reason: 'Doublon' } },
      { route: 'PATCH /work-categories/:id', ...id(ids.category), body: { name: `${MARK} ter` } },
      { route: 'PATCH /leave/types/:id', ...id(ids.leaveType), body: { name: `${MARK} ter` } },
      { route: 'DELETE /leave/holidays/:id', ...id(ids.holiday) },
      { route: 'GET /leave/requests/:id', ...id(ids.leave[0]) },
      { route: 'POST /leave/requests/:id/approve', ...id(ids.leave[0]) },
      { route: 'POST /leave/requests/:id/cancel', ...id(ids.leave[0]), body: { reason: 'Annulée' } },
      { route: 'POST /leave/requests/:id/reject', ...id(ids.leave[1]), body: { reason: 'Non' } },
      { route: 'PUT /groups/:id', ...id(ids.group), body: save },
      { route: 'PUT /roles/:id', ...id(ids.role), body: { name: `${MARK} ter`, rights: ['leave'] } },
      { route: 'PUT /roles/:id/active', ...id(ids.role), body: { active: false } },
      { route: 'PUT /roles/employees/:id', ...id(ids.staff), body: { roles: ['hr_manager'], groupRoles: [] } },
      { route: 'GET /subscription/invoices/:id', ...id(ids.invoice) },
      { route: 'POST /subscription/invoices/:id/pay', ...id(ids.invoice), answer: 409 }, // annulée : n'est plus à payer
      { route: 'POST /subscription/invoices/:id/refresh', ...id(ids.invoice) },
      { route: 'GET /payroll/compensations/:employeeId', ...sheet(ids.staff) },
      { route: 'POST /payroll/compensations/:employeeId', ...sheet(ids.staff), body: { type: 'hourly', amount: '1000', effectiveFrom: dayOf(0) } },
      { route: 'GET /payroll/months/:month/employees/:employeeId', ...sheet(ids.staff) },
      { route: 'GET /payroll/months/:month/employees/:employeeId/recap', ...sheet(ids.staff) },
      { route: 'POST /payroll/months/:month/payouts', body: { items: [{ employeeId: ids.staff, remaining: ids.remaining, amount: '50' }], paidOn: dayOf(0), method: 'cash' } },
      { route: 'POST /payroll/months/:month/employees/:employeeId/payouts/:id/cancel', ...sheet(ids.staff, { id: ids.payout }), body: { reason: 'Erreur' } },
      { route: 'POST /payroll/months/:month/prepare', ...seen(ids.third) },
      { route: 'POST /payroll/months/:month/validate', ...seen(ids.third) },
      { route: 'PUT /payroll/months/:month/employees/:employeeId/lines/:key', ...sheet(ids.second, { key: `comp-${ids.compensation}` }), body: { amount: '1' } },
      { route: 'DELETE /payroll/months/:month/employees/:employeeId/lines/:key', ...sheet(ids.second, { key: `comp-${ids.compensation}` }) },
      { route: 'POST /payroll/months/:month/employees/:employeeId/extras', ...sheet(ids.second), body: { kind: 'bonus', label: 'Prime', amount: '1' } },
      { route: 'DELETE /payroll/months/:month/employees/:employeeId/extras/:id', ...sheet(ids.second, { id: ids.extra }) },
      { route: 'POST /payroll/compensations/:employeeId/:id/changes', ...sheet(ids.second, { id: ids.compensation }), body: { amount: '1', effectiveFrom: dayOf(0) } },
      { route: 'POST /payroll/compensations/:employeeId/:id/end', ...sheet(ids.second, { id: ids.compensation }), body: { endedOn: dayOf(0) } },
      { route: 'POST /payroll/contributions/:id/changes', ...id(ids.contribution), body: contribution },
      { route: 'POST /payroll/contributions/:id/end', ...id(ids.contribution), body: { from: monthOf(1) } },
      // Identifiant dans la demande
      { route: 'GET /time-entries', query: `from=${dayOf(-10)}&to=${dayOf(0)}&employeeId=${ids.staff}` },
      { route: 'GET /time-entries/review', query: `cursor=${ids.entry}`, empty: true },
      { route: 'GET /leave/requests', query: `employeeId=${ids.staff}` },
      { route: 'GET /leave/balances', query: `employeeId=${ids.staff}` },
      { route: 'GET /notifications', query: `cursor=${ids.notification}`, empty: true, by: staff },
      { route: 'POST /notifications/read-all', body: { lastId: ids.notification }, empty: true, by: staff },
      { route: 'GET /analytics', query: `${range}&groupId=${ids.group}` },
      { route: 'GET /analytics', query: `${range}&categoryId=${ids.category}` },
      { route: 'POST /time-entries', body: { ...hours, employeeId: ids.staff, reason: 'Oubli', categoryIds: [ids.category], start: '13:00', end: '14:00' } },
      { route: 'POST /time-entries', body: { ...hours, categoryIds: [ids.category] } },
      { route: 'POST /leave/requests/preview', body: { ...absence, typeId: ids.leaveType, employeeId: ids.staff } },
      { route: 'POST /leave/requests', body: { ...absence, typeId: ids.leaveType, employeeId: ids.staff, comment: 'Saisie' } },
      { route: 'POST /leave/requests', body: { ...absence, typeId: ids.leaveType } },
      { route: 'POST /leave/balances/adjust', body: { employeeId: ids.staff, typeId: ids.balanceType, days: 5, reason: 'Correction' } },
      { route: 'POST /leave/year-end/:year', body: { typeId: ids.balanceType, keepDays: 0, employeeIds: [ids.staff], reason: 'Report' } },
      { route: 'POST /groups', body: { ...save, name: `${MARK} nouvelle équipe` } },
      { route: 'POST /payroll/contributions', body: { ...contribution, name: 'Mutuelle', excluded: [ids.staff] } },
      { route: 'PUT /notifications/reminders', body: reminders },
      { route: 'POST /groups/:id/archive', ...id(ids.group) },
      { route: 'POST /employees/:id/archive', ...id(ids.staff) },
      { route: 'POST /employees/:id/restore', ...id(ids.staff) },
      // Le sien et celui d'une autre, mélangés
      { route: 'PUT /roles/employees/:id', ...id(mine.own), body: { roles: [ids.roleCode], groupRoles: [] }, only: 'intruder' },
      { route: 'POST /groups', body: { name: 'Mixte', memberIds: [mine.own, ids.staff], leaderIds: [] }, only: 'intruder' },
      { route: 'POST /time-entries', body: { ...hours, categoryIds: [mine.ownCategory, ids.category] }, only: 'intruder' },
      { route: 'POST /leave/balances/adjust', body: { employeeId: ids.staff, typeId: mine.ownType, days: 5, reason: 'Correction' }, only: 'intruder' },
      { route: 'POST /leave/year-end/:year', body: { typeId: mine.ownType, keepDays: 0, employeeIds: [ids.staff], reason: 'Report' }, only: 'intruder', empty: true },
    ];
  }
});

interface Ids {
  staff: string; noAccount: string; second: string; third: string; device: string; notification: string; dataRequests: string[]; entry: string; category: string;
  leaveType: string; balanceType: string; holiday: string; leave: string[]; group: string; role: string; roleCode: string; invoice: string;
  compensation: string; contribution: string; extra: string; payout: string; remaining: string; version: string;
}

/** Une entreprise avec au moins un élément de chaque sorte. */
async function buildCompany(t: TestApp) {
  const owner = await t.registerCompany();
  const staff = await t.addMember(owner, 'employee');
  const ok = async (sent: PromiseLike<Answer>) => {
    const r = await sent;
    if (r.status >= 300) throw new Error(`Préparation : ${r.status} ${r.text}`);
    return r.body as never as Record<string, never>;
  };
  const named = (items: { id: string; name: string }[], name: string) => items.find((i) => i.name === name)!.id;
  await ok(t.post('/auth/confirm-password', owner, { password: PASSWORD }));
  await t.setSubscription(owner, 'active', null, new Date(Date.now() + 20 * 86_400_000));
  const [invoice] = await asOwner<{ id: string }>('select id from billing.invoice where company_id = $1', [owner.ctx.companyId]);
  await asOwner('update platform.company set display_name = $2, legal_name = $2 where id = $1', [owner.ctx.companyId, `${MARK} SARL`]);
  await asOwner('update hr.employee set last_name = $2 where company_id = $1', [owner.ctx.companyId, MARK]);
  const [noAccount, second, third] = [await t.addEmployee(owner, { lastName: MARK }), await t.addEmployee(owner, { lastName: MARK }), await t.addEmployee(owner, { lastName: MARK })];
  await ok(t.post(`/employees/${noAccount}/invitation`, owner, { delivery: 'link', email: `invite${randomUUID()}@demo.test` }));

  const category = named((await ok(t.post('/work-categories', owner, { name: `${MARK} atelier` }))).items, `${MARK} atelier`);
  const entry = await ok(t.post('/time-entries', staff, { date: dayOf(-2), start: '08:00', end: '12:00', categoryIds: [category], comment: MARK }));
  const type = { name: `${MARK} congé`, isPaid: true, needsApproval: true, overdraw: 'warn', maxDaysBack: null, isConfidential: false };
  await ok(t.post('/leave/types', owner, { ...type, requiresBalance: false, daysPerMonth: null }));
  const types = (await ok(t.post('/leave/types', owner, { ...type, name: `${MARK} solde`, requiresBalance: true, daysPerMonth: 2 }))).types;
  const [leaveType, balanceType] = [named(types, type.name), named(types, `${MARK} solde`)];
  const holiday = named((await ok(t.post('/leave/holidays', owner, { date: dayOf(200), name: `${MARK} fête`, halfDay: false }))).items, `${MARK} fête`);
  const leave: string[] = [];
  for (const day of [30, 60]) leave.push((await ok(t.post('/leave/requests', staff, { typeId: leaveType, start: dayOf(day), end: dayOf(day + 3), comment: MARK }))).id);
  const group = await t.addGroup(owner, [staff.employeeId], [staff.employeeId], `${MARK} équipe`);
  const role = ((await ok(t.post('/roles', owner, { name: `${MARK} rôle`, rights: ['hours'] }))).items as { id: string; code: string; name: string }[]).find((x) => x.name === `${MARK} rôle`)!;
  for (const body of [{ message: MARK }, { field: 'workPhone', value: '+22890000000' }, { field: 'jobTitle', value: MARK }]) await ok(t.post('/me/data-requests', staff, body));
  const dataRequests = ((await ok(t.get('/me/data-requests', staff))).items as { id: string; field: string | null }[])
    .sort((a, b) => [null, 'workPhone', 'jobTitle'].indexOf(a.field) - [null, 'workPhone', 'jobTitle'].indexOf(b.field)).map((r) => r.id);

  const month = `/payroll/months/${monthOf(-1)}`;
  const salary = async (id: string) => (await ok(t.post(`/payroll/compensations/${id}`, owner, { type: 'monthly_salary', amount: '450000', effectiveFrom: `${monthOf(-3)}-01`, label: MARK }))).items[0]['id'] as string;
  await salary(staff.employeeId); await salary(third);
  const compensation = await salary(second);
  const rule = { name: `${MARK} caisse`, mode: 'percent', employee: '4', employer: '8', types: ['monthly_salary'], includeBonuses: true, excluded: [], from: monthOf(-3) };
  const contribution = (await ok(t.post('/payroll/contributions', owner, rule))).items[0]['id'] as string;
  const seen = async (id: string) => ((await ok(t.get(month, owner))).items as { employee: { id: string }; version: string; total: string }[]).find((i) => i.employee.id === id)!;
  await ok(t.post(`${month}/validate`, owner, { items: [{ employeeId: staff.employeeId, version: (await seen(staff.employeeId)).version }] }));
  const { total } = await seen(staff.employeeId);
  await ok(t.post(`${month}/payouts`, owner, { items: [{ employeeId: staff.employeeId, remaining: total, amount: '100' }], paidOn: dayOf(0), method: 'cash', reference: MARK }));
  const paid = await ok(t.get(`${month}/employees/${staff.employeeId}`, owner)) as unknown as { payouts: { id: string }[]; payment: { remaining: string } };
  const { lines } = await ok(t.post(`${month}/employees/${second}/extras`, owner, { kind: 'bonus', label: MARK, amount: '1000' })) as unknown as { lines: { key: string }[] };

  await t.http.post('/auth/login').set('x-device-label', MARK).send({ email: (await ok(t.get('/me', staff))).user['email'], password: PASSWORD });
  const device = ((await ok(t.get('/me/devices', staff))).devices as { id: string; current: boolean }[]).find((d) => !d.current)!.id;
  const notification = (await ok(t.get('/notifications', staff))).items[0]['id'] as string;
  const ids: Ids = {
    staff: staff.employeeId, noAccount, second, third, device, notification, dataRequests, entry: entry.id, category, leaveType, balanceType, holiday, leave, group,
    role: role.id, roleCode: role.code, invoice: invoice.id, compensation, contribution, extra: lines.find((l) => l.key.startsWith('extra-'))!.key.slice(6),
    payout: paid.payouts[0].id, remaining: paid.payment.remaining, version: (await seen(third)).version,
  };
  return { owner, staff, ids };
}

/** Empreinte de tout ce que la base garde sur une entreprise. */
async function snapshot(s: Session): Promise<Record<string, string>> {
  const tables = await asOwner<{ name: string }>(`
    select format('%I.%I', n.nspname, c.relname) as name from pg_class c join pg_namespace n on n.oid = c.relnamespace
    join pg_attribute a on a.attrelid = c.oid and a.attname = 'company_id' and not a.attisdropped
    where c.relkind in ('r', 'p') and not c.relispartition order by 1`);
  const parts = tables.map(({ name }) => `select '${name}' as name, count(*) || ':' || coalesce(md5(string_agg(x::text, '|' order by x::text)), '') as hash from ${name} x where company_id = $1`);
  const rows = await asOwner<{ name: string; hash: string }>(parts.join(' union all '), [s.ctx.companyId]);
  return Object.fromEntries(rows.map((r) => [r.name, r.hash]));
}
