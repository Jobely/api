import { sql } from 'kysely';
import { PASSWORD, Session, TestApp, asOwner, createTestApp } from './helpers';

const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

describe('Paie, lot 1 : responsabilités et rémunérations (e2e)', () => {
  let t: TestApp;
  let owner: Session;
  let staff: Session & { employeeId: string };
  let finance: Session & { employeeId: string };
  let payroll: Session & { employeeId: string };
  let hr: Session & { employeeId: string };

  const confirm = (s: Session, password = PASSWORD) => t.post('/auth/confirm-password', s, { password });
  const url = (employeeId: string, rest = '') => `/payroll/compensations/${employeeId}${rest}`;
  const pay = (s: Session, employeeId: string, body: object = {}) =>
    t.post(url(employeeId), s, { type: 'monthly_salary', amount: '150000', effectiveFrom: day(-60), ...body });
  const setRoles = (s: Session, id: string, roles: string[]) => t.http.put(`/roles/employees/${id}`).set('Authorization', `Bearer ${s.token}`).send({ roles });
  const audit = (s: Session, action: string) =>
    asOwner<{ details: Record<string, unknown> }>('select details from audit.audit_log where company_id = $1 and action = $2 order by id', [s.ctx.companyId, action]);

  const override = (s: Session, key: string, value: string) => asOwner(
    'insert into billing.entitlement_override (company_id, key, value, reason, created_by) values ($1, $2, $3::jsonb, \'test\', $4)', [s.ctx.companyId, key, value, s.ctx.userId]);

  beforeAll(async () => {
    t = await createTestApp();
    owner = await t.registerCompany();
    await override(owner, 'max_employees', 'null');
    staff = await t.addMember(owner, 'employee');
    hr = await t.addMember(owner, 'hr_manager');
    payroll = await t.addMember(owner, 'payroll_manager');
    finance = await t.addMember(owner, 'finance_manager');
    for (const s of [owner, payroll, finance]) expect((await confirm(s)).status).toBe(204);
  });
  afterAll(async () => { await t.app.close(); });

  describe('responsabilités', () => {
    it('le propriétaire nomme puis retire un responsable ; l\'effet est immédiat et journalisé', async () => {
      const p = await t.addMember(owner, 'employee');
      expect((await t.get('/payroll/compensations', p)).status).toBe(403);

      const named = await setRoles(owner, p.employeeId, ['hr_manager', 'payroll_manager']);
      expect(named.status).toBe(200);
      const holders = (body: { items: { code: string; holders: { id: string }[] }[] }) =>
        body.items.filter((r) => r.holders.some((h) => h.id === p.employeeId)).map((r) => r.code);
      expect(holders(named.body)).toEqual(['hr_manager', 'payroll_manager']);
      expect((await t.get('/payroll/compensations', p)).status).toBe(200);
      expect((await t.get('/me', p)).body.permissions).toEqual(expect.arrayContaining(['compensation.configure', 'leave.review', 'attendance.submit']));

      const reduced = await setRoles(owner, p.employeeId, ['hr_manager']);
      expect(holders(reduced.body)).toEqual(['hr_manager']);
      expect((await t.get('/payroll/compensations', p)).status).toBe(403);
      expect((await setRoles(owner, p.employeeId, [])).status).toBe(200);
      expect((await t.get('/me', p)).body.permissions).not.toContain('leave.review');
      const log = await audit(owner, 'roles.changed');
      expect(log.map((l) => l.details)).toEqual(expect.arrayContaining([
        { added: 'hr_manager,payroll_manager', removed: '' }, { added: '', removed: 'payroll_manager' }]));
    });

    it('seul qui peut attribuer des rôles y accède ; le responsable RH ne se donne pas la paie', async () => {
      for (const s of [staff, hr, payroll, finance]) {
        expect((await t.get('/roles', s)).status).toBe(403);
        expect((await setRoles(s, s.employeeId, ['payroll_manager'])).status).toBe(403);
      }
    });

    it('on ne donne pas un droit que l\'on n\'a pas soi-même', async () => {
      const admin = await t.addMember(owner, 'company_admin'); // possède roles.assign, sans accès aux salaires
      const accomplice = await t.addMember(owner, 'employee');
      for (const role of ['payroll_manager', 'finance_manager']) {
        expect((await setRoles(admin, accomplice.employeeId, [role])).status).toBe(403);
        expect((await setRoles(admin, admin.employeeId, [role])).status).toBe(403);
      }
      expect((await t.get('/payroll/compensations', accomplice)).status).toBe(403);
    });

    it.each([[['company_owner']], [['team_leader']], [['hr_manager', 'hr_manager']], ['hr_manager'], [undefined]])('refuse %j', async (roles) => {
      const r = await setRoles(owner, staff.employeeId, roles as string[]);
      expect(r.status).toBe(400);
      expect(r.body.code).toBe('validation_error');
    });

    it('refuse une fiche sans compte, archivée, le propriétaire et une autre entreprise', async () => {
      const other = await t.registerCompany();
      const [me] = (await t.get('/employees', owner)).body.items.filter((e: { firstName: string }) => e.firstName === 'Amina');
      const code = async (r: Promise<{ status: number; body: { code: string } }>) => { const x = await r; return [x.status, x.body.code]; };
      expect(await code(setRoles(owner, await t.addEmployee(owner), ['hr_manager']))).toEqual([409, 'member_without_account']);
      expect(await code(setRoles(owner, await t.addEmployee(owner, { status: 'archived' }), ['hr_manager']))).toEqual([409, 'employee_archived']);
      expect(await code(setRoles(owner, me.id, ['hr_manager']))).toEqual([409, 'owner_has_all_rights']);
      expect(await code(setRoles(other, staff.employeeId, ['hr_manager']))).toEqual([404, 'employee_not_found']);
      expect((await t.get('/roles', other)).body.items.every((r: { holders: object[] }) => r.holders.length === 0)).toBe(true);
    });
  });

  describe('confirmation du mot de passe', () => {
    it('exigée avant chaque écriture, liée à la session, valable 10 minutes', async () => {
      const boss = await t.registerCompany();
      const id = await t.addEmployee(boss);
      const denied = await pay(boss, id);
      expect([denied.status, denied.body.code]).toEqual([403, 'password_confirmation_required']);
      expect((await t.get(url(id), boss)).body.items).toEqual([]);

      const wrong = await confirm(boss, 'Mauvais-Mot-2026');
      expect([wrong.status, wrong.body.code]).toEqual([400, 'current_password_invalid']);
      expect((await pay(boss, id)).status).toBe(403);
      expect((await confirm(boss)).status).toBe(204);
      const created = await pay(boss, id);
      expect(created.status).toBe(201);

      const item = created.body.items[0].id;
      await asOwner('update platform.device_session set password_confirmed_at = now() - interval \'11 minutes\' where id = $1', [boss.ctx.sessionId]);
      expect((await t.post(url(id, `/${item}/changes`), boss, { amount: '1', effectiveFrom: day(0) })).body.code).toBe('password_confirmation_required');
      expect((await t.post(url(id, `/${item}/end`), boss)).body.code).toBe('password_confirmation_required');
    });

    it('des essais répétés verrouillent le compte', async () => {
      const boss = await t.registerCompany();
      for (let i = 0; i < 5; i++) await confirm(boss, 'Mauvais-Mot-2026');
      expect((await confirm(boss)).status).toBe(429);
    });
  });

  describe('rémunérations', () => {
    it.each([
      ['monthly_salary', false], ['daily', false], ['per_mission', false], ['fixed_contract', false], ['stipend', false], ['hourly', true],
    ])('%s : dépend des heures = %s', async (type, hoursBased) => {
      const id = await t.addEmployee(owner);
      const r = await pay(owner, id, { type, amount: '2500', label: 'Atelier' });
      expect(r.status).toBe(201);
      expect(r.body).toMatchObject({ canEdit: true, currency: 'XOF', items: [{ type, hoursBased, label: 'Atelier', currency: 'XOF', endedOn: null, current: { amount: '2500' } }] });
    });

    it('un bénévole n\'a pas de montant ; une indemnité peut s\'y ajouter', async () => {
      const id = await t.addEmployee(owner);
      expect((await pay(owner, id, { type: 'volunteer' })).status).toBe(400);
      const r = await pay(owner, id, { type: 'volunteer', amount: undefined });
      expect(r.status).toBe(201);
      expect(r.body.items[0]).toMatchObject({ type: 'volunteer', currency: null, hoursBased: false, current: { amount: null } });
      expect((await t.post(url(id, `/${r.body.items[0].id}/changes`), owner, { amount: '10', effectiveFrom: day(0) })).status).toBe(400);
      expect((await pay(owner, id, { type: 'stipend', amount: '20000' })).body.items).toHaveLength(2);
      const row = (await t.get('/payroll/compensations', owner)).body.items.find((e: { id: string }) => e.id === id);
      expect(row.types.sort()).toEqual(['stipend', 'volunteer']);
    });

    it('un changement garde l\'historique et s\'applique à sa date', async () => {
      const id = await t.addEmployee(owner);
      const first = (await pay(owner, id, { reason: 'Embauche' })).body.items[0];
      const change = (amount: string, from: string, reason?: string) => t.post(url(id, `/${first.id}/changes`), owner, { amount, effectiveFrom: from, reason });
      await change('200000', day(-10), 'Augmentation');
      const future = (await change('300000', day(30))).body.items[0];
      expect(future.current).toMatchObject({ amount: '200000', effectiveFrom: day(-10), reason: 'Augmentation', by: 'Amina Koffi' });
      expect(future.history.map((v: { amount: string }) => v.amount)).toEqual(['300000', '200000', '150000']);
      // Une erreur se corrige à la même date : la dernière saisie l'emporte, l'autre reste visible.
      const fixed = (await change('210000', day(-10))).body.items[0];
      expect(fixed.current.amount).toBe('210000');
      expect(fixed.history).toHaveLength(4);
      expect(fixed.startsOn).toBe(day(-60));
      const early = await change('1', day(-61));
      expect(early.body.fields).toEqual([{ field: 'effectiveFrom', rules: ['notBeforeStart'] }]);
    });

    it('deux changements simultanés sont tous deux conservés', async () => {
      const id = await t.addEmployee(owner);
      const item = (await pay(owner, id)).body.items[0].id;
      const both = await Promise.all(['1000', '2000', '3000'].map((amount) => t.post(url(id, `/${item}/changes`), owner, { amount, effectiveFrom: day(0) })));
      expect(both.map((r) => r.status)).toEqual([201, 201, 201]);
      expect((await t.get(url(id), owner)).body.items[0].history).toHaveLength(4);
    });

    it('s\'arrête à une date, ou s\'annule si elle a été saisie par erreur', async () => {
      const id = await t.addEmployee(owner);
      const a = (await pay(owner, id)).body.items[0].id;
      expect((await t.post(url(id, `/${a}/end`), owner, { endedOn: day(-61) })).status).toBe(400);
      const ended = (await t.post(url(id, `/${a}/end`), owner, { endedOn: day(-1) })).body.items[0];
      expect(ended).toMatchObject({ endedOn: day(-1), current: null, neverApplied: false });
      expect((await t.post(url(id, `/${a}/end`), owner)).body.code).toBe('compensation_ended');
      expect((await t.post(url(id, `/${a}/changes`), owner, { amount: '1', effectiveFrom: day(0) })).body.code).toBe('compensation_ended');

      const b = (await pay(owner, id, { type: 'hourly', amount: '900', effectiveFrom: day(-5) })).body.items[0].id;
      const cancelled = (await t.post(url(id, `/${b}/end`), owner)).body.items.find((i: { id: string }) => i.id === b);
      expect(cancelled).toMatchObject({ neverApplied: true, current: null, history: [{ amount: '900' }] });
      expect((await t.get('/payroll/compensations', owner)).body.items.find((e: { id: string }) => e.id === id).types).toEqual([]);
    });

    it.each([
      ['type', { type: 'salaire' }], ['type', { type: "monthly_salary'; drop table hr.employee; --" }], ['amount', { amount: undefined }], ['amount', { amount: '0' }],
      ['amount', { amount: '-5' }], ['amount', { amount: '1e9' }], ['amount', { amount: '12.5' }], ['amount', { amount: 150000 }], ['amount', { amount: '1 OR 1=1' }],
      ['effectiveFrom', { effectiveFrom: '2027-02-30' }], ['effectiveFrom', { effectiveFrom: undefined }], ['label', { label: 'x'.repeat(81) }], ['label', { label: { $gt: '' } }],
      ['currency', { currency: 'EUR' }],
    ])('refuse une saisie invalide (%s)', async (field, body) => {
      const r = await pay(owner, staff.employeeId, body);
      expect(r.status).toBe(400);
      expect(r.body.code).toBe('validation_error');
      expect(JSON.stringify(r.body)).toContain(field);
    });

    it('un texte contenant du SQL ou du HTML est gardé tel quel, sans effet', async () => {
      const id = await t.addEmployee(owner);
      const label = "'); drop table hr.employee; --<script>";
      expect((await pay(owner, id, { label, reason: label })).body.items[0]).toMatchObject({ label, current: { reason: label } });
      expect((await t.get('/employees', owner)).status).toBe(200);
    });
  });

  describe('droits et confidentialité', () => {
    it('collaborateur, RH et responsable d\'équipe ne voient ni ne modifient aucun salaire', async () => {
      const leader = await t.addMember(owner, 'team_leader');
      for (const s of [staff, hr, leader]) {
        expect((await t.get('/payroll/compensations', s)).status).toBe(403);
        expect((await t.get(url(staff.employeeId), s)).status).toBe(403);
        expect((await pay(s, staff.employeeId)).status).toBe(403);
      }
    });

    it('les responsables paie et finance fixent celle des autres, jamais la leur ; le propriétaire si', async () => {
      for (const s of [payroll, finance]) {
        const id = await t.addEmployee(owner);
        expect((await pay(s, id)).status).toBe(201);
        const own = await pay(s, s.employeeId);
        expect([own.status, own.body.code]).toEqual([403, 'own_compensation_forbidden']);
        // Fixée par le propriétaire, elle se consulte sans pouvoir être changée ni arrêtée.
        const item = (await pay(owner, s.employeeId)).body.items[0].id;
        expect((await t.get(url(s.employeeId), s)).body).toMatchObject({ canEdit: false, items: [{ current: { amount: '150000' } }] });
        expect((await t.post(url(s.employeeId, `/${item}/changes`), s, { amount: '999999', effectiveFrom: day(0) })).body.code).toBe('own_compensation_forbidden');
        expect((await t.post(url(s.employeeId, `/${item}/end`), s)).body.code).toBe('own_compensation_forbidden');
      }
      const me = (await t.get('/me', owner)).body.employee.id;
      expect((await pay(owner, me)).status).toBe(201);
    });

    it('la liste ne contient aucun montant ; chaque consultation du détail est journalisée, sans montant', async () => {
      const boss = await t.registerCompany();
      await confirm(boss);
      const id = await t.addEmployee(boss);
      const item = (await pay(boss, id, { amount: '777777', reason: 'motif 777777' })).body.items[0].id;
      await t.post(url(id, `/${item}/changes`), boss, { amount: '888888', effectiveFrom: day(0) });
      expect(JSON.stringify((await t.get('/payroll/compensations', boss)).body)).not.toMatch(/777777|888888|amount/);
      await t.get(url(id), boss);
      await t.get(url(id), boss);
      expect(await audit(boss, 'compensation.view')).toHaveLength(2);
      const all = await asOwner('select action, details from audit.audit_log where company_id = $1', [boss.ctx.companyId]);
      expect(JSON.stringify(all)).not.toMatch(/777777|888888/);
      expect(all).toEqual(expect.arrayContaining([expect.objectContaining({ action: 'compensation.created' }), expect.objectContaining({ action: 'compensation.changed' })]));
    });

    it('les montants et motifs sont chiffrés, et illisibles une fois recopiés sur une autre ligne', async () => {
      const boss = await t.registerCompany();
      await confirm(boss);
      const [a, b] = [await t.addEmployee(boss), await t.addEmployee(boss)];
      const rich = (await pay(boss, a, { amount: '654321', reason: 'Confidentiel' })).body.items[0].id;
      const poor = (await pay(boss, b, { amount: '1000' })).body.items[0].id;
      const rows = await asOwner<{ raw: string }>('select encode(parameters_enc, \'escape\') || row_to_json(v)::text as raw from payroll.compensation_arrangement_version v where company_id = $1', [boss.ctx.companyId]);
      expect(rows).toHaveLength(2);
      for (const r of rows) expect(r.raw).not.toMatch(/654321|Confidentiel/);
      // Même un accès direct à la base ne permet pas de se copier le salaire d'un autre.
      await asOwner('alter table payroll.compensation_arrangement_version disable trigger user');
      await asOwner('update payroll.compensation_arrangement_version set parameters_enc = (select parameters_enc from payroll.compensation_arrangement_version where arrangement_id = $1) where arrangement_id = $2', [rich, poor]);
      await asOwner('alter table payroll.compensation_arrangement_version enable trigger user');
      expect((await t.get(url(b), boss)).status).toBe(500);
      expect((await t.get(url(a), boss)).body.items[0].current.amount).toBe('654321');
    });

    it('une autre entreprise ne voit ni ne modifie rien', async () => {
      const other = await t.registerCompany();
      await confirm(other);
      const id = await t.addEmployee(owner);
      const item = (await pay(owner, id)).body.items[0].id;
      const mine = await t.addEmployee(other);
      expect((await t.get(url(id), other)).status).toBe(404);
      expect((await pay(other, id)).status).toBe(404);
      expect((await t.post(url(mine, `/${item}/changes`), other, { amount: '1', effectiveFrom: day(0) })).status).toBe(404);
      expect((await t.post(url(mine, `/${item}/end`), other)).status).toBe(404);
      expect((await t.get('/payroll/compensations', other)).body.items.map((e: { id: string }) => e.id)).not.toContain(id);
      expect((await t.get(url(id), owner)).body.items[0].endedOn).toBeNull();
    });

    it('la base refuse l\'accès direct hors du rôle paie, et toute modification d\'une version', async () => {
      await expect(t.db.withContext(owner.ctx, (trx) => sql`select 1 from payroll.compensation_arrangement`.execute(trx))).rejects.toThrow(/permission denied/);
      const asPay = (q: ReturnType<typeof sql>) => t.db.withContext(owner.ctx, (trx) => t.db.asPayroll(trx, () => q.execute(trx)));
      await expect(asPay(sql`update payroll.compensation_arrangement_version set version_no = 9`)).rejects.toThrow(/permission denied/);
      await expect(asPay(sql`update payroll.compensation_arrangement set currency = 'EUR'`)).rejects.toThrow(/permission denied/);
      await expect(asPay(sql`delete from payroll.compensation_arrangement`)).rejects.toThrow(/permission denied/);
      // Après asPayroll, la transaction retrouve son rôle : iam est de nouveau lisible, la paie ne l'est plus.
      const after = (q: ReturnType<typeof sql>) => t.db.withContext(owner.ctx, async (trx) => {
        await t.db.asPayroll(trx, () => sql`select 1`.execute(trx));
        return (await q.execute(trx)).rows.length;
      });
      expect(await after(sql`select 1 from iam.role limit 1`)).toBe(1);
      await expect(after(sql`select 1 from payroll.compensation_arrangement`)).rejects.toThrow(/permission denied/);
    });

    it('abonnement inactif : 402 ; module retiré de la formule : 403', async () => {
      const boss = await t.registerCompany();
      expect((await t.get('/payroll/compensations', boss)).status).toBe(200);
      await override(boss, 'module.payroll', 'false');
      expect((await t.get('/payroll/compensations', boss)).body.code).toBe('module_not_included');
      await t.setSubscription(boss, 'trialing', new Date(Date.now() - 1000));
      expect((await t.get('/payroll/compensations', boss)).status).toBe(402);
    });
  });
});

describe('Paie sans clé, ou avec une autre clé', () => {
  const start = async (key: string | undefined) => {
    const before = process.env.PAYROLL_ENCRYPTION_KEY;
    if (key === undefined) delete process.env.PAYROLL_ENCRYPTION_KEY; else process.env.PAYROLL_ENCRYPTION_KEY = key;
    try { return await createTestApp(); } finally { process.env.PAYROLL_ENCRYPTION_KEY = before; }
  };

  it('répond 503 et n\'enregistre rien', async () => {
    const a = await createTestApp();
    const owner = await a.registerCompany();
    await a.post('/auth/confirm-password', owner, { password: PASSWORD });
    const id = await a.addEmployee(owner);
    const body = { type: 'monthly_salary', amount: '1000', effectiveFrom: '2026-01-01' };
    const none = await start(undefined);
    const r = await none.post(`/payroll/compensations/${id}`, owner, body);
    expect([r.status, r.body.code]).toEqual([503, 'payroll_not_configured']);
    expect((await a.get(`/payroll/compensations/${id}`, owner)).body.items).toEqual([]);
    expect((await a.post(`/payroll/compensations/${id}`, owner, body)).status).toBe(201);
    const other = await start(Buffer.alloc(32, 1).toString('base64'));
    expect((await other.get(`/payroll/compensations/${id}`, owner)).body.code).toBe('payroll_key_mismatch');
    await Promise.all([a, none, other].map((x) => x.app.close()));
    await expect(start('trop-court')).rejects.toThrow(/PAYROLL_ENCRYPTION_KEY/);
  });
});
