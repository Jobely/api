import { asOwner, createTestApp, PASSWORD, Session, TestApp } from './helpers';
import { Controller, Get } from '@nestjs/common';
import { sql } from 'kysely';
import { RequirePermission } from '../src/auth/permission.guard';

/** Routes factices : le garde est testé indépendamment des modules métier. */
@Controller('probe')
class ProbeController {
  @Get('view') @RequirePermission('employees.view') view() { return { ok: true }; }
  @Get('create') @RequirePermission('employees.create') create() { return { ok: true }; }
  @Get('payroll') @RequirePermission('payroll.estimate.view' as never) payroll() { return { ok: true }; }
  @Get('unknown') @RequirePermission('employees.inconnue' as never) unknown() { return { ok: true }; }
}

const past = () => new Date(Date.now() - 60_000);
const future = () => new Date(Date.now() + 3_600_000);

describe('Permissions et accès lié à l\'abonnement', () => {
  let t: TestApp;
  let owner: Session;
  beforeAll(async () => { t = await createTestApp([ProbeController]); });
  beforeEach(async () => { owner = await t.registerCompany(); });
  afterAll(async () => { await t.app.close(); });

  const expectError = async (path: string, s: Session, status: number, code: string) => {
    const r = await t.get(path, s);
    expect([r.status, r.body.code]).toEqual([status, code]);
  };
  const audit = (s: Session) => t.db.withContext(s.ctx, (trx) =>
    trx.selectFrom('audit.audit_log').select(['action', 'outcome', 'actor_membership_id', 'details'])
      .where('action', '=', 'access.denied').execute(), { allowInactiveSubscription: true });

  it('refuse sans jeton (401)', async () => {
    expect((await t.http.get('/probe/create')).status).toBe(401);
  });

  it('autorise le propriétaire et refuse un simple employé (403), refus journalisé', async () => {
    expect((await t.get('/probe/create', owner)).status).toBe(200);
    const employee = await t.addMember(owner, 'employee');
    expect((await t.get('/probe/view', employee)).status).toBe(200);
    await expectError('/probe/create', employee, 403, 'permission_denied');

    const rows = await audit(owner);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      outcome: 'denied', actor_membership_id: employee.ctx.membershipId,
      details: { permission: 'employees.create', reason: 'permission_denied', method: 'GET', route: '/probe/create' },
    });
    const other = await t.registerCompany();
    expect(await audit(other)).toHaveLength(0);
  });

  it('refuse une permission absente du catalogue', async () => {
    await expectError('/probe/unknown', owner, 403, 'permission_denied');
  });

  it('refuse un module non inclus dans la formule, même au propriétaire', async () => {
    expect((await t.get('/probe/payroll', owner)).status).toBe(200);
    await asOwner('insert into billing.entitlement_override (company_id, key, value, reason, created_by) values ($1, \'module.payroll\', \'false\', \'test\', \'test\')', [owner.ctx.companyId]);
    await expectError('/probe/payroll', owner, 403, 'module_not_included');
  });

  it('un rôle révoqué cesse d\'agir sans attendre l\'expiration du jeton', async () => {
    const hr = await t.addMember(owner, 'hr_manager');
    expect((await t.get('/probe/create', hr)).status).toBe(200);
    await t.db.withContext(owner.ctx, (trx) => sql`
      update iam.role_assignment set revoked_at = now() where membership_id = ${hr.ctx.membershipId}`.execute(trx));
    await expectError('/probe/create', hr, 403, 'permission_denied');
  });

  it.each(['suspended', 'left'])('une appartenance « %s » perd tout accès immédiatement', async (status) => {
    const hr = await t.addMember(owner, 'hr_manager');
    await t.db.withContext(owner.ctx, (trx) => sql`
      update platform.membership set status = ${status} where id = ${hr.ctx.membershipId}`.execute(trx));
    await expectError('/probe/view', hr, 401, 'session_revoked');
    await expectError('/me', hr, 401, 'session_revoked');
  });

  it('refuse un contexte qui mélange la session d\'une entreprise et l\'identité d\'une autre', async () => {
    const other = await t.registerCompany();
    const forged = { ...owner.ctx, companyId: other.ctx.companyId, membershipId: other.ctx.membershipId };
    await expect(t.db.withContext(forged, async () => 'ok')).rejects.toMatchObject({ status: 401 });
  });

  it('essai terminé : tout est bloqué (402) sauf connexion, /me et déconnexion ; rien n\'est supprimé', async () => {
    const employee = await t.addMember(owner, 'employee');
    await t.setSubscription(owner, 'trialing', past());
    await expectError('/probe/view', owner, 402, 'subscription_restricted');
    await expectError('/probe/view', employee, 402, 'subscription_restricted');

    const me = await t.get('/me', owner);
    expect(me.status).toBe(200);
    expect(me.body.subscriptionActive).toBe(false);
    const login = await t.http.post('/auth/login').send({ email: me.body.user.email, password: PASSWORD });
    expect(login.status).toBe(200);

    await t.setSubscription(owner, 'active', null, future());
    expect((await t.get('/probe/view', owner)).status).toBe(200);
    expect((await t.get('/me', owner)).body.subscriptionActive).toBe(true);
    const count = await t.db.withContext(owner.ctx, (trx) => trx.selectFrom('hr.employee').select('id').execute());
    expect(count).toHaveLength(2);

    await t.setSubscription(owner, 'expired');
    const out = await t.http.post('/auth/logout').set('Authorization', `Bearer ${owner.token}`);
    expect(out.status).toBe(204);
  });

  // « active » sans période payée ne donne aucun accès : c'est la date payée qui compte, pas l'étiquette.
  it.each([
    ['trialing', 'future', null, null, 200], ['trialing', null, null, null, 402], ['active', null, null, null, 402],
    ['active', null, 'future', 'future', 200], ['active', null, 'past', 'future', 200], ['active', null, 'past', 'past', 402],
    ['restricted', null, 'future', 'future', 402], ['suspended', null, 'future', 'future', 402],
    ['canceled', null, 'future', 'future', 402], ['expired', null, 'future', 'future', 402],
  ] as const)('abonnement %s (essai : %s, payé : %s, grâce : %s) → %i', async (status, trial, paid, grace, expected) => {
    const date = (d: string | null) => (d === 'future' ? future() : d === 'past' ? past() : null);
    const paidEnd = date(paid); // avant la grâce : elle ne peut pas finir plus tôt, même d'une milliseconde
    await t.setSubscription(owner, status, date(trial), paidEnd, date(grace));
    expect((await t.get('/probe/view', owner)).status).toBe(expected);
  });

  it('la base refuse aussi la création d\'un collaborateur après l\'essai (JB001)', async () => {
    await t.setSubscription(owner, 'trialing', past());
    await expect(t.db.withContext(owner.ctx, (trx) => sql`
      insert into hr.employee (company_id, first_name, last_name) values (${owner.ctx.companyId}, 'A', 'B')`.execute(trx),
    { allowInactiveSubscription: true })).rejects.toMatchObject({ code: 'JB001' });
  });

  it('l\'abonnement d\'une autre entreprise reste invisible', async () => {
    const other = await t.registerCompany();
    const r = await t.db.withContext(owner.ctx, (trx) =>
      sql<{ a: boolean }>`select billing.has_active_access(${other.ctx.companyId}) as a`.execute(trx));
    expect(r.rows[0].a).toBe(false);
  });
});
