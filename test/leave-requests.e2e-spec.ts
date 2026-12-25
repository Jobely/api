import { sql } from 'kysely';
import { asOwner, createTestApp, Session, TestApp } from './helpers';

type Member = Session & { employeeId: string };
interface TypeRow { id: string; name: string }
interface Item { id: string; employee: { id: string }; typeName: string | null; status: string; days: number }

const DAY = 86_400_000;
const iso = (d: number) => new Date(d).toISOString().slice(0, 10);
const today = Date.parse(iso(Date.now())); // fuseau de l'entreprise de test : UTC
/** Un lundi, dans un mois environ ; `at(n)` : n jours plus tard. */
const monday = today + (28 + ((8 - new Date(today).getUTCDay()) % 7)) * DAY;
const at = (n: number) => iso(monday + n * DAY);
const ago = (n: number) => iso(today - n * DAY);

describe('Congés : demander, déclarer, décider', () => {
  let t: TestApp;
  let owner: Session;
  let hr: Member;
  let kossi: Member;
  let types: Record<string, string>;
  beforeAll(async () => { t = await createTestApp(); });
  beforeEach(async () => {
    owner = await t.registerCompany();
    hr = await t.addMember(owner, 'hr_manager');
    kossi = await t.addMember(owner, 'employee');
    types = Object.fromEntries((await t.get('/leave/types', kossi)).body.items.map((x: TypeRow) => [x.name, x.id]));
  });
  afterAll(async () => { await t.app.close(); });

  const code = (r: { status: number; body: { code?: string } }) => [r.status, r.body.code];
  const rule = (r: { status: number; body: { fields?: { field: string; rules: string[] }[] } }) => [r.status, r.body.fields?.[0].field, r.body.fields?.[0].rules[0]];
  /** Du lundi au vendredi, par défaut. */
  const body = (b: object = {}) => ({ typeId: types['Congé payé'], start: at(0), end: at(4), ...b });
  const ask = (s: Session, b: object = {}) => t.post('/leave/requests', s, body(b));
  const preview = (s: Session, b: object = {}) => t.post('/leave/requests/preview', s, body(b));
  const asked = async (s: Session = kossi, b: object = {}): Promise<string> => {
    const r = await ask(s, b);
    expect(r.status).toBe(201);
    return r.body.id;
  };
  const approve = (s: Session, id: string, b: object = {}) => t.post(`/leave/requests/${id}/approve`, s, b);
  const reject = (s: Session, id: string, b: object = { reason: 'Trop d\'absents' }) => t.post(`/leave/requests/${id}/reject`, s, b);
  const cancel = (s: Session, id: string, b: object = {}) => t.post(`/leave/requests/${id}/cancel`, s, b);
  const view = async (id: string, s: Session = kossi) => (await t.get(`/leave/requests/${id}`, s)).body;
  const toDecide = async (s: Session) => (await t.get('/leave/requests/review', s)).body as { total: number; items: (Item & { advice: Record<string, unknown> })[] };
  const paid = async (s: Session = kossi) => (await t.get('/leave/balances', s)).body.balances[0] as { days: number; pendingDays: number };
  const setType = (name: string, b: object) => t.patch(`/leave/types/${types[name]}`, owner, b);
  const credit = (days: number) => t.post('/leave/balances/adjust', hr, { employeeId: kossi.employeeId, typeId: types['Congé payé'], days, reason: 'Solde de départ' });
  /** Kossi rapporte directement à ce responsable. */
  const leader = async (): Promise<Member> => {
    const m = await t.addMember(owner, 'employee');
    const r = await t.http.put(`/employees/${kossi.employeeId}/manager`).set('Authorization', `Bearer ${owner.token}`).send({ managerId: m.employeeId });
    expect(r.status).toBe(200);
    return m;
  };
  const audits = (action: string) => asOwner<{ details: Record<string, unknown> }>(
    'select details from audit.audit_log where company_id = $1 and action = $2 order by id', [owner.ctx.companyId, action]);

  describe('demander', () => {
    it('une demande attend un accord et réserve ses jours, sans les retirer', async () => {
      await credit(10);
      const r = await ask(kossi, { comment: 'Mariage' });
      expect(r.status).toBe(201);
      expect(r.body).toMatchObject({
        typeName: 'Congé payé', start: at(0), end: at(4), days: 5, status: 'pending', declared: false, comment: 'Mariage',
        own: true, canDecide: false, canWithdraw: true, canCancel: false, advice: null,
        history: [{ type: 'submitted', by: 'Kossi Mensah', comment: 'Mariage' }],
      });
      expect(await paid()).toMatchObject({ days: 10, pendingDays: 5 });
      expect((await t.get('/leave/requests', kossi)).body.items.map((i: Item) => i.id)).toEqual([r.body.id]);
    });

    it('compte les jours choisis par l\'entreprise, sans les fériés, à la demi-journée', async () => {
      const days = async (b: object) => (await preview(kossi, b)).body.days;
      expect(await days({ end: at(6) })).toBe(6); // dimanche exclu
      expect(await days({ startHalf: true, endHalf: true })).toBe(4);
      expect(await days({ end: at(0), endHalf: true })).toBe(0.5);
      await t.post('/leave/holidays', hr, { date: at(1), name: 'Férié' });
      await t.post('/leave/holidays', hr, { date: at(2), name: 'Demi-férié', halfDay: true });
      expect(await days({})).toBe(3.5);
      expect(await days({ start: at(2), startHalf: true })).toBe(2); // demi-férié et demi-journée : jamais négatif
      await t.http.put('/leave/settings').set('Authorization', `Bearer ${owner.token}`).send({ workingDays: [6, 7] });
      expect(await days({ end: at(13) })).toBe(4);
      expect((await preview(kossi)).body.issues).toEqual([{ code: 'no_counted_day', blocking: true }]);
      expect(rule(await ask(kossi))).toEqual([400, 'end', 'noCountedDay']);
    });

    it('permission : un jour ou une demi-journée, sans toucher au solde', async () => {
      const id = await asked(kossi, { typeId: types['Permission'], end: at(0), startHalf: true });
      expect((await approve(hr, id)).body).toMatchObject({ days: 0.5, status: 'approved', typeName: 'Permission' });
      expect(await paid()).toMatchObject({ days: 0, pendingDays: 0 });
    });

    it('maladie : simple déclaration, enregistrée sans accord, même après coup', async () => {
      const r = await ask(kossi, { typeId: types['Maladie'], start: ago(31), end: ago(20) });
      expect(r.status).toBe(201);
      expect(r.body).toMatchObject({ status: 'approved', declared: true, canCancel: true, history: [{ type: 'declared' }] });
      expect(rule(await ask(kossi, { typeId: types['Maladie'], start: ago(32), end: ago(32) }))).toEqual([400, 'start', 'leaveTooOld']);
    });

    it('le délai est celui de l\'entreprise ; les RH saisissent sans limite pour un autre, pas un responsable', async () => {
      const old = { start: ago(60), end: ago(50) };
      expect(rule(await ask(kossi, old))).toEqual([400, 'start', 'leaveTooOld']);
      const boss = await leader();
      const forKossi = { ...old, employeeId: kossi.employeeId, comment: 'Oubli' };
      expect(rule(await ask(boss, forKossi))).toEqual([400, 'start', 'leaveTooOld']);
      expect((await ask(hr, forKossi)).status).toBe(201);
      await setType('Congé payé', { maxDaysBack: null });
      expect((await ask(kossi, { start: ago(90), end: ago(80) })).status).toBe(201);
    });

    it('solde insuffisant : averti par défaut, refusé si l\'entreprise l\'a choisi', async () => {
      await credit(6);
      await asked(); // 5 jours réservés
      const next = { start: at(7), end: at(8) };
      const p = await preview(kossi, next);
      expect(p.status).toBe(200);
      expect(p.body).toEqual({ days: 2, immediate: false, balance: { current: 6, pending: 5, after: -1 }, issues: [{ code: 'balance_insufficient', blocking: false }] });
      await setType('Congé payé', { overdraw: 'block' });
      expect((await preview(kossi, next)).body.issues).toEqual([{ code: 'balance_insufficient', blocking: true }]);
      expect(code(await ask(kossi, next))).toEqual([409, 'leave_balance_insufficient']);
      expect((await ask(kossi, { start: at(7), end: at(7) })).status).toBe(201);
    });

    it('deux envois simultanés ne se partagent pas le même solde', async () => {
      await setType('Congé payé', { overdraw: 'block' });
      await credit(5);
      const both = await Promise.all([ask(kossi), ask(kossi, { start: at(7), end: at(11) })]);
      expect(both.map((r) => r.status).sort()).toEqual([201, 409]);
      expect(await paid()).toMatchObject({ days: 5, pendingDays: 5 });
    });

    it('jamais deux absences aux mêmes dates ; deux demi-journées du même jour, oui', async () => {
      await asked(kossi, { end: at(0), endHalf: true });
      expect((await preview(kossi)).body.issues).toContainEqual({ code: 'overlap', blocking: true });
      expect(code(await ask(kossi, { typeId: types['Maladie'] }))).toEqual([409, 'leave_overlap']);
      const afternoon = await asked(kossi, { end: at(0), startHalf: true });
      await cancel(kossi, afternoon);
      expect((await ask(kossi, { end: at(0), startHalf: true })).status).toBe(201); // dates libérées
    });

    it('refuse des dates incohérentes et un type désactivé', async () => {
      expect(rule(await ask(kossi, { end: at(-1) }))).toEqual([400, 'end', 'notBeforeStart']);
      expect(rule(await ask(kossi, { end: at(0), startHalf: true, endHalf: true }))).toEqual([400, 'endHalf', 'emptyDay']);
      expect(rule(await ask(kossi, { end: at(800) }))).toEqual([400, 'end', 'maxRange']);
      for (const bad of [{ start: '2027-02-30' }, { typeId: 'x' }, { startHalf: 'oui' }, { days: 3 }]) expect((await ask(kossi, bad)).status).toBe(400);
      await setType('Permission', { isActive: false });
      expect(rule(await ask(kossi, { typeId: types['Permission'] }))).toEqual([400, 'typeId', 'exists']);
      expect((await t.get('/leave/types', kossi)).body.items.map((x: TypeRow) => x.name)).not.toContain('Permission');
    });
  });

  describe('décider', () => {
    it('accorder retire les jours, une seule fois', async () => {
      await credit(10);
      const id = await asked();
      const results = await Promise.all([approve(hr, id), approve(owner, id)]);
      expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
      expect(code(await reject(hr, id))).toEqual([409, 'leave_not_actionable']);
      expect(await paid()).toMatchObject({ days: 5, pendingDays: 0 });
      expect((await view(id)).history.map((h: { type: string }) => h.type)).toEqual(['submitted', 'approved']);
      expect((await t.get('/leave/balances', kossi)).body.movements[0]).toMatchObject({ type: 'taken', days: -5, date: at(0) });
    });

    it('refuser exige un motif, visible par l\'intéressé, et libère les jours', async () => {
      const id = await asked();
      expect((await reject(hr, id, {})).status).toBe(400);
      expect((await reject(hr, id)).body).toMatchObject({ status: 'rejected' });
      expect((await view(id)).history.at(-1)).toMatchObject({ type: 'rejected', by: 'Kossi Mensah', comment: 'Trop d\'absents' });
      expect(await paid()).toMatchObject({ days: 0, pendingDays: 0 });
      expect((await ask(kossi)).status).toBe(201);
    });

    it('accorder au-delà du solde : possible, avec un avertissement', async () => {
      const id = await asked();
      expect((await toDecide(hr)).items[0].advice).toMatchObject({ balanceInsufficient: true });
      expect((await approve(hr, id)).status).toBe(200);
      expect((await paid()).days).toBe(-5);
    });

    it('signale les collègues absents et les heures déclarées, sans bloquer', async () => {
      const others = [await t.addMember(owner, 'employee'), await t.addMember(owner, 'employee')];
      await approve(hr, await asked(others[0], { start: at(3), end: at(8) }));
      await asked(others[1], { start: at(-3), end: at(0) });
      await asked(await t.addMember(owner, 'employee'), { start: at(5), end: at(5) }); // hors période
      const id = await asked(kossi);
      const { advice } = await view(id, hr);
      expect(advice).toMatchObject({ hoursDeclared: false, absentCount: 2 });
      expect(advice.absent).toEqual([
        { firstName: 'Kossi', lastName: 'Mensah', start: at(-3), end: at(0), pending: true },
        { firstName: 'Kossi', lastName: 'Mensah', start: at(3), end: at(8), pending: false }]);
      expect((await approve(hr, id)).status).toBe(200);

      const yesterday = { date: ago(1), start: '08:00', end: '12:00' };
      expect((await t.post('/time-entries', kossi, yesterday)).status).toBe(201);
      const sick = { typeId: types['Maladie'], start: ago(1), end: iso(today + DAY) };
      expect((await preview(kossi, sick)).body.issues).toEqual([{ code: 'hours_declared', blocking: false }]);
      expect((await ask(kossi, sick)).status).toBe(201);
    });

    it('nul ne décide de sa propre demande ; le propriétaire s\'accorde la sienne, tracé', async () => {
      // Comme toute personne invitée, un RH est aussi collaborateur.
      await asOwner(`insert into iam.role_assignment (company_id, membership_id, role_id, scope_type)
        select $1, $2, id, 'company' from iam.role where is_system and code = 'employee'`, [owner.ctx.companyId, hr.ctx.membershipId]);
      const id = await asked(hr);
      expect((await toDecide(hr)).total).toBe(0);
      expect((await view(id, hr)).canDecide).toBe(false);
      expect(code(await approve(hr, id))).toEqual([409, 'own_leave_forbidden']);
      expect((await approve(owner, id)).status).toBe(200);
      const mine = await ask(owner);
      expect(mine.body).toMatchObject({ status: 'approved', declared: false, canCancel: true, history: [{ type: 'recorded' }] });
      expect((await audits('leave.record')).map((a) => a.details.own)).toEqual([true]);
    });

    it('saisir pour un autre : accordé d\'emblée, motif obligatoire, tracé', async () => {
      const employeeId = await t.addEmployee(owner, { firstName: 'Paul' }); // sans compte
      expect(rule(await ask(hr, { employeeId }))).toEqual([400, 'comment', 'requiredOnBehalf']);
      const r = await ask(hr, { employeeId, comment: 'Appel téléphonique' });
      expect(r.body).toMatchObject({ status: 'approved', own: false, history: [{ type: 'recorded', comment: 'Appel téléphonique' }] });
      expect((await audits('leave.record')).map((a) => a.details)).toEqual([{ employeeId, own: false }]);
      const gone = await t.addEmployee(owner, { status: 'archived' });
      expect(code(await ask(hr, { employeeId: gone, comment: 'x' }))).toEqual([409, 'employee_archived']);
    });
  });

  describe('annuler', () => {
    it('l\'intéressé retire une demande en attente, pas un congé accordé', async () => {
      const id = await asked();
      expect((await cancel(kossi, id)).body).toMatchObject({ status: 'withdrawn', history: [{}, { type: 'withdrawn' }] });
      const next = await asked();
      await approve(hr, next);
      expect((await view(next)).canCancel).toBe(false);
      expect(code(await cancel(kossi, next, { reason: 'Changement' }))).toEqual([409, 'leave_not_actionable']);
    });

    it('un responsable annule un congé accordé : motif obligatoire, jours rendus', async () => {
      await credit(10);
      const id = await asked();
      expect(code(await cancel(hr, id, { reason: 'x' }))).toEqual([409, 'leave_not_actionable']); // en attente : refuser
      await approve(hr, id);
      expect(rule(await cancel(hr, id))).toEqual([400, 'reason', 'required']);
      expect((await cancel(hr, id, { reason: 'Reporté ensemble' })).body.status).toBe('canceled');
      expect(code(await cancel(hr, id, { reason: 'encore' }))).toEqual([409, 'leave_not_actionable']);
      expect((await paid()).days).toBe(10);
      expect((await t.get('/leave/balances', kossi)).body.movements[0]).toMatchObject({ type: 'reversal', days: 5, reason: 'Reporté ensemble' });
      expect((await audits('leave.cancel')).length).toBe(1);
    });

    it('une déclaration s\'annule par son auteur, avec un motif', async () => {
      const id = await asked(kossi, { typeId: types['Maladie'], start: ago(1), end: ago(-3) });
      expect(rule(await cancel(kossi, id))).toEqual([400, 'reason', 'required']);
      expect((await cancel(kossi, id, { reason: 'Guéri plus tôt' })).body.status).toBe('canceled');
      const byHr = (await ask(hr, { typeId: types['Maladie'], employeeId: kossi.employeeId, comment: 'Appel' })).body.id;
      expect(code(await cancel(kossi, byHr, { reason: 'Non' }))).toEqual([409, 'leave_not_actionable']);
    });

    it('les jours rendus sont ceux retirés, même si le type a changé depuis', async () => {
      await credit(10);
      const id = await asked();
      await approve(hr, id);
      await setType('Congé payé', { requiresBalance: false });
      await cancel(hr, id, { reason: 'Annulé' });
      await setType('Congé payé', { requiresBalance: true });
      expect((await paid()).days).toBe(10);
    });
  });

  describe('qui voit quoi', () => {
    it('le responsable direct décide, sans connaître un type confidentiel', async () => {
      const boss = await leader();
      const id = await asked();
      const { total, items } = await toDecide(boss);
      expect([total, items[0].id, items[0].typeName]).toEqual([1, id, null]);
      expect((await t.get('/leave/todo', boss)).body).toEqual({ toReview: 1 });
      expect((await approve(boss, id)).body).toMatchObject({ status: 'approved', typeName: null });
      expect((await view(id)).typeName).toBe('Congé payé');
      expect((await view(id, hr)).typeName).toBe('Congé payé');
      const permission = await asked(kossi, { typeId: types['Permission'], start: at(7), end: at(7) });
      expect((await view(permission, boss)).typeName).toBe('Permission');
      const p = await preview(boss, { employeeId: kossi.employeeId, start: at(14), end: at(15) });
      expect(p.body).toMatchObject({ immediate: true, balance: null });
      const absences = await t.get(`/leave/absences?from=${at(0)}&to=${at(30)}`, boss);
      expect(absences.body.items.map((i: Item) => [i.id, i.typeName])).toEqual([[id, null]]);
    });

    it('absences : seulement les accordées de la période', async () => {
      const id = await asked();
      const list = async (from: string, to: string) => (await t.get(`/leave/absences?from=${from}&to=${to}`, hr)).body.items?.map((i: Item) => i.id);
      expect(await list(at(0), at(4))).toEqual([]);
      await approve(hr, id);
      expect(await list(at(4), at(9))).toEqual([id]);
      expect(await list(at(5), at(9))).toEqual([]);
      expect((await t.get(`/leave/absences?from=${at(0)}&to=${at(92)}`, hr)).status).toBe(400);
      expect((await t.get(`/leave/absences?from=${at(1)}&to=${at(0)}`, hr)).status).toBe(400);
    });

    it('un collègue, un administrateur ou un autre responsable ne voit rien', async () => {
      const id = await asked();
      const colleague = await t.addMember(owner, 'employee');
      const admin = await t.addMember(owner, 'company_admin');
      const otherBoss = await t.addMember(owner, 'team_leader');
      for (const s of [colleague, admin, otherBoss]) {
        expect((await t.get(`/leave/requests/${id}`, s)).status).toBe(404);
        expect((await t.get(`/leave/requests?employeeId=${kossi.employeeId}`, s)).status).toBe(404);
      }
      for (const s of [colleague, admin]) {
        expect(code(await approve(s, id))).toEqual([403, 'permission_denied']);
        for (const path of ['/leave/requests/review', '/leave/todo', `/leave/absences?from=${at(0)}&to=${at(1)}`])
          expect((await t.get(path, s)).status).toBe(403);
      }
      expect((await approve(otherBoss, id)).status).toBe(404);
      expect((await cancel(colleague, id)).status).toBe(404);
      expect((await ask(colleague, { employeeId: kossi.employeeId, comment: 'x' })).status).toBe(404);
      expect((await preview(otherBoss, { employeeId: kossi.employeeId })).status).toBe(404);
      expect((await toDecide(otherBoss)).items).toEqual([]);
      expect((await view(id)).status).toBe('pending');
      expect((await audits('access.denied')).filter((a) => a.details.permission === 'leave.review').length).toBeGreaterThanOrEqual(8);
    });

    it('rien ne passe d\'une entreprise à l\'autre', async () => {
      const other = await t.registerCompany();
      const id = await asked();
      expect((await t.get(`/leave/requests/${id}`, other)).status).toBe(404);
      for (const act of [approve, reject]) expect((await act(other, id)).status).toBe(404);
      expect((await cancel(other, id, { reason: 'x' })).status).toBe(404);
      expect((await toDecide(other)).total).toBe(0);
      expect((await ask(other)).status).toBe(400); // type d'une autre entreprise
      expect((await ask(other, { employeeId: kossi.employeeId, comment: 'x' })).status).toBe(404);
    });

    it('un abonnement expiré bloque les demandes', async () => {
      await t.setSubscription(owner, 'trialing', new Date(Date.now() - 1000));
      expect(code(await ask(kossi))).toEqual([402, 'subscription_restricted']);
    });
  });

  it('la base refuse aussi : écriture directe, historique réécrit, décision sans droit', async () => {
    const id = await asked();
    const raw = (s: Session, q: ReturnType<typeof sql>) => t.db.withContext(s.ctx, (trx) => q.execute(trx));
    for (const q of [
      sql`update absence.leave_request set status = 'approved'`, sql`delete from absence.leave_request`,
      sql`insert into absence.leave_request_event (company_id, leave_request_id, event_type, actor_membership_id)
          values (${owner.ctx.companyId}, ${id}, 'approved', ${owner.ctx.membershipId})`,
      sql`select absence.take_days(${id})`,
      sql`insert into absence.leave_ledger_entry (company_id, employee_id, leave_type_id, entry_type, quantity, effective_on, reason, created_by_membership_id)
          values (${owner.ctx.companyId}, ${kossi.employeeId}, ${types['Congé payé']}, 'reversal', 9, current_date, 'x', ${owner.ctx.membershipId})`,
    ]) await expect(raw(owner, q)).rejects.toMatchObject({ code: '42501' });
    await expect(raw(kossi, sql`select absence.decide_leave(${id}, true, null)`)).rejects.toMatchObject({ code: 'JB046' });
    await expect(raw(await t.registerCompany(), sql`select absence.cancel_leave(${id}, 'x')`)).rejects.toMatchObject({ code: 'JB046' });
    expect((await view(id)).status).toBe('pending');
  });
});
