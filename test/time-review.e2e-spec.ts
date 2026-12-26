import { sql } from 'kysely';
import { asOwner, createTestApp, Session, TestApp } from './helpers';

const day = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);
type Member = Session & { employeeId: string };

describe('Validation des heures', () => {
  let t: TestApp;
  let owner: Session;
  let kossi: Member;
  let chief: Member;
  beforeAll(async () => { t = await createTestApp(); });
  beforeEach(async () => {
    owner = await t.registerCompany();
    kossi = await t.addMember(owner, 'employee');
    chief = await t.addMember(owner, 'employee');
  });
  afterAll(async () => { await t.app.close(); });

  const declare = async (s: Session, body: object = {}) => {
    const r = await t.declareHours(s, { date: day(1), start: '08:30', end: '17:00', breakMinutes: 60, ...body });
    expect(r.status).toBe(201);
    return r.body as { id: string };
  };
  const act = (s: Session, id: string, action: string, body: object = {}) => t.post(`/time-entries/${id}/${action}`, s, { version: 1, ...body });
  const put = (s: Session, id: string, body: object) => t.correctHours(s, id, { date: day(1), start: '08:30', end: '16:00', breakMinutes: 60, version: 1, ...body });
  const get = async (s: Session, id: string) => (await t.get(`/time-entries/${id}`, s)).body;
  const code = (r: { status: number; body: { code?: string } }) => [r.status, r.body.code];
  const audits = async (action: string) => (await asOwner<{ details: Record<string, unknown> }>(
    'select details from audit.audit_log where company_id = $1 and action = $2 order by id', [owner.ctx.companyId, action])).map((a) => a.details);
  const ownerEmployee = async () => (await t.get('/me', owner)).body.employee.id as string;

  describe('contrôle', () => {
    beforeEach(async () => { await t.addGroup(owner, [kossi.employeeId], [chief.employeeId]); });

    it('confirmer : heures retenues, auteur, historique ; plus rien à modifier', async () => {
      const e = await declare(kossi);
      expect(await get(chief, e.id)).toMatchObject({ own: false, canConfirm: true, canContest: true });
      expect(await get(kossi, e.id)).toMatchObject({ own: true, canConfirm: false, canContest: false, editable: true });
      const r = await act(chief, e.id, 'confirm');
      expect(r.status).toBe(200);
      expect(r.body).toMatchObject({ status: 'confirmed', canConfirm: false, canContest: true, editable: false });
      expect(r.body.history.map((h: { type: string }) => h.type)).toEqual(['submitted', 'confirmed']);
      const [row] = await asOwner('select validated_minutes as m, confirmed_by_membership_id as by from worktime.time_entry where id = $1', [e.id]);
      expect(row).toEqual({ m: 450, by: chief.ctx.membershipId });
      expect(code(await act(chief, e.id, 'confirm'))).toEqual([409, 'time_entry_not_editable']);
      expect(code(await put(kossi, e.id, {}))).toEqual([409, 'time_entry_not_editable']);
      expect(await audits('time_entry.self_confirm')).toEqual([]);
    });

    it('contester : motif obligatoire ; le collaborateur maintient, puis le responsable tranche', async () => {
      const e = await declare(kossi);
      expect((await act(chief, e.id, 'contest')).status).toBe(400);
      expect((await act(chief, e.id, 'contest', { reason: 'Départ vu à 16 h' })).body.status).toBe('disputed');
      expect((await t.get('/time-entries/todo', kossi)).body).toEqual({ toReview: 0, toAnswer: [{ id: e.id, date: day(1), status: 'disputed' }] });
      expect((await act(kossi, e.id, 'maintain')).status).toBe(400);
      const kept = await act(kossi, e.id, 'maintain', { reason: 'Inventaire jusqu\'à 17 h' });
      expect(kept.body).toMatchObject({ status: 'submitted', version: 1, durationMinutes: 450 });
      const list = (await t.get('/time-entries/review', chief)).body;
      expect(list).toMatchObject({ total: 1, items: [{ id: e.id, employee: { id: kossi.employeeId }, lastEvent: { type: 'maintained', comment: 'Inventaire jusqu\'à 17 h' } }] });
      expect((await act(chief, e.id, 'confirm')).body.history.map((h: { type: string }) => h.type)).toEqual(['submitted', 'disputed', 'maintained', 'confirmed']);
      expect(code(await act(kossi, e.id, 'maintain', { reason: 'Encore' }))).toEqual([409, 'time_entry_not_editable']);
    });

    it('demander une correction : seule une nouvelle version y répond', async () => {
      const e = await declare(kossi);
      expect((await act(chief, e.id, 'request-correction', { reason: 'Pause oubliée' })).body.status).toBe('correction_requested');
      expect(code(await act(kossi, e.id, 'maintain', { reason: 'Non' }))).toEqual([409, 'time_entry_not_editable']);
      expect((await t.get('/time-entries/review?state=waiting', chief)).body).toMatchObject({ total: 1, items: [{ lastEvent: { comment: 'Pause oubliée' } }] });
      expect((await put(kossi, e.id, { reason: 'Corrigé' })).body).toMatchObject({ status: 'corrected', version: 2 });
      expect(code(await act(chief, e.id, 'confirm'))).toEqual([409, 'time_entry_changed']); // l'écran montrait la version 1
      expect((await act(chief, e.id, 'confirm', { version: 2 })).body.status).toBe('confirmed');
    });

    it('rouvrir des heures confirmées efface la validation, pas l\'historique', async () => {
      const e = await declare(kossi);
      await act(chief, e.id, 'confirm');
      const r = await act(chief, e.id, 'request-correction', { reason: 'Erreur de jour' });
      expect(r.body.status).toBe('correction_requested');
      expect(r.body.history.map((h: { type: string }) => h.type)).toEqual(['submitted', 'confirmed', 'correction_requested']);
      const [row] = await asOwner('select validated_minutes as m, confirmed_by_membership_id as by, confirmed_at as at from worktime.time_entry where id = $1', [e.id]);
      expect(row).toEqual({ m: null, by: null, at: null });
      expect((await put(kossi, e.id, { reason: 'Corrigé' })).status).toBe(200);
    });

    it('confirmer et corriger en même temps : jamais une version non vue', async () => {
      const e = await declare(kossi);
      const [confirmed, corrected] = await Promise.all([act(chief, e.id, 'confirm'), put(kossi, e.id, {})]);
      expect([confirmed.status, corrected.status].sort()).toEqual([200, 409]);
      const [row] = await asOwner<{ m: number | null; d: number }>('select validated_minutes as m, declared_minutes as d from worktime.time_entry where id = $1', [e.id]);
      expect(row).toEqual(confirmed.status === 200 ? { m: 450, d: 450 } : { m: null, d: 390 });
    });

    it('nul ne contrôle ses propres heures ni ne confirme celles qu\'il a saisies', async () => {
      const own = await declare(chief);
      expect((await act(chief, own.id, 'confirm')).status).toBe(404); // il n'est pas dans son groupe
      const typed = await declare(chief, { employeeId: kossi.employeeId, reason: 'Sans téléphone' });
      expect(code(await act(chief, typed.id, 'confirm'))).toEqual([403, 'self_review_forbidden']);
      expect(await get(chief, typed.id)).toMatchObject({ canConfirm: false, canContest: true });

      const hr = await t.addMember(owner, 'hr_manager');
      const hrHours = await declare(owner, { employeeId: hr.employeeId, reason: 'Relevé' });
      for (const [action, body] of [['confirm', {}], ['contest', { reason: 'x' }], ['request-correction', { reason: 'x' }]] as const) {
        expect(code(await act(hr, hrHours.id, action, body))).toEqual([403, 'self_review_forbidden']);
      }
      expect((await t.get('/time-entries/review', hr)).body.items.map((i: { id: string }) => i.id).sort()).toEqual([own.id, typed.id].sort());
      expect((await act(hr, typed.id, 'confirm')).status).toBe(200); // une autre personne le peut
    });

    it('le propriétaire peut confirmer ses heures et celles qu\'il a saisies, avec une trace', async () => {
      const own = await declare(owner);
      const typed = await declare(owner, { employeeId: kossi.employeeId, reason: 'Sans téléphone' });
      const normal = await declare(kossi, { date: day(2) });
      expect((await t.get('/time-entries/todo', owner)).body.toReview).toBe(3);
      for (const e of [own, typed, normal]) expect((await act(owner, e.id, 'confirm')).body.status).toBe('confirmed');
      expect(await audits('time_entry.self_confirm')).toEqual([{ employeeId: await ownerEmployee() }, { employeeId: kossi.employeeId }]);
    });

    it('liste à contrôler : périmètre, ordre et pagination', async () => {
      const other = await t.addMember(owner, 'employee');
      await declare(other);
      const ids: string[] = [];
      for (const n of [4, 3, 2]) ids.push((await declare(kossi, { date: day(n) })).id);
      const first = (await t.get('/time-entries/review?limit=2', chief)).body;
      expect(first.total).toBe(3);
      const next = (await t.get(`/time-entries/review?limit=2&cursor=${first.nextCursor}`, chief)).body;
      expect([...first.items, ...next.items].map((i: { id: string }) => i.id)).toEqual(ids);
      expect(next.nextCursor).toBeNull();
      expect((await t.get('/time-entries/review', kossi)).status).toBe(403);
      expect((await t.get('/time-entries/todo', kossi)).body).toEqual({ toReview: 0, toAnswer: [] });
      await asOwner(`insert into worktime.time_period (company_id, period, status, closed_at) values ($1, daterange($2, $3, '[]'), 'closed', now())`,
        [owner.ctx.companyId, day(4), day(3)]);
      expect((await t.get('/time-entries/review', chief)).body.total).toBe(1);
      expect(code(await act(chief, ids[0], 'confirm'))).toEqual([409, 'period_closed']);
    });

    it('permissions et isolation', async () => {
      const e = await declare(kossi);
      const admin = await t.addMember(owner, 'company_admin');
      expect(code(await act(admin, e.id, 'confirm'))).toEqual([403, 'permission_denied']);
      expect(code(await act(kossi, e.id, 'confirm'))).toEqual([403, 'permission_denied']);
      const elsewhere = await t.registerCompany();
      for (const action of ['confirm', 'contest', 'request-correction', 'maintain']) {
        expect((await act(elsewhere, e.id, action, action === 'confirm' ? {} : { reason: 'Intrusion' })).status).toBe(404);
      }
      expect((await t.get('/time-entries/review', elsewhere)).body).toEqual({ total: 0, items: [], nextCursor: null });
      await expect(t.db.withContext(chief.ctx, (trx) => sql`update worktime.time_entry set confirmed_by_membership_id = ${owner.ctx.membershipId} where id = ${e.id}`.execute(trx)))
        .rejects.toMatchObject({ code: '42501' });
    });
  });
});
