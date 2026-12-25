import { sql } from 'kysely';
import { asOwner, createTestApp, Session, TestApp } from './helpers';

type Member = Session & { employeeId: string };

// Fuseau de l'entreprise de test : UTC. Le dernier jour du mois précédent date toujours de 31 jours au plus.
const now = new Date();
const lastDay = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 0)).toISOString().slice(0, 10);
const month = lastDay.slice(0, 7);
const current = now.toISOString().slice(0, 7);

describe('Clôture mensuelle des heures', () => {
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

  const code = (r: { status: number; body: { code?: string } }) => [r.status, r.body.code];
  const recap = (s: Session, m = month) => t.get(`/time-periods/${m}`, s);
  const close = (s: Session, m = month) => t.post(`/time-periods/${m}/close`, s);
  const reopen = (s: Session, body: object = { reason: 'Oubli d\'une prime de nuit' }) => t.post(`/time-periods/${month}/reopen`, s, body);
  const declare = (s: Session, body: object = {}) => t.post('/time-entries', s, { date: lastDay, start: '08:00', end: '12:00', ...body });
  const declared = async (s: Session, body: object = {}): Promise<string> => {
    const r = await declare(s, body);
    expect(r.status).toBe(201);
    return r.body.id;
  };
  const act = (s: Session, id: string, action: string, body: object = {}) => t.post(`/time-entries/${id}/${action}`, s, { version: 1, ...body });
  const confirmed = async (body: object = {}) => {
    const id = await declared(kossi, body);
    expect((await act(hr, id, 'confirm')).status).toBe(200);
    return id;
  };
  const entry = async (id: string, s: Session = kossi) => (await t.get(`/time-entries/${id}`, s)).body;
  const audits = (action: string) => asOwner<{ details: Record<string, unknown>; resource_id: string | null }>(
    'select details, resource_id from audit.audit_log where company_id = $1 and action = $2 order by id', [owner.ctx.companyId, action]);

  it('récapitulatif : heures retenues, reste à traiter, collaborateurs sans heures', async () => {
    await confirmed();
    const waiting = await declared(kossi, { start: '13:00', end: '17:00' });
    const idle = await t.addEmployee(owner, { firstName: 'Paul', lastName: 'Adjei' });
    await t.addEmployee(owner, { lastName: 'Parti', status: 'archived' });
    await t.addEmployee(owner, { lastName: 'Nouvelle', hiredOn: `${current}-01` }); // arrivée après ce mois
    const r = await recap(hr);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ month, status: 'open', ended: true, canClose: false, canReopen: false, totalMinutes: 240, pendingCount: 1, history: [] });
    expect(r.body.pending).toEqual([{ id: waiting, date: lastDay, status: 'submitted', employee: { id: kossi.employeeId, firstName: 'Kossi', lastName: 'Mensah' } }]);
    expect(r.body.employees).toHaveLength(3); // Paul, RH, Kossi ; Amina est arrivée ce mois-ci
    expect(r.body.employees[0]).toEqual({ id: idle, firstName: 'Paul', lastName: 'Adjei', minutes: 0, pending: 0, absences: [] });
    expect(r.body.employees.find((e: { id: string }) => e.id === kossi.employeeId)).toMatchObject({ minutes: 240, pending: 1 });
  });

  it('refuse un mois en cours, futur ou mal écrit', async () => {
    expect((await recap(owner, current)).body).toMatchObject({ ended: false, canClose: false });
    expect(code(await close(owner, current))).toEqual([409, 'period_not_ended']);
    expect(code(await close(owner, '2099-01'))).toEqual([409, 'period_not_ended']);
    for (const m of ['2026-13', '2026-1', '0000-01', 'x']) expect((await close(owner, m)).status).toBe(400);
  });

  it('refuse tant qu\'une déclaration n\'est pas confirmée, quel que soit son état', async () => {
    const id = await declared(kossi);
    const refused = async () => {
      expect(code(await close(hr))).toEqual([409, 'period_has_pending']);
      expect((await recap(hr)).body).toMatchObject({ status: 'open', pendingCount: 1, history: [] });
    };
    await refused();
    await act(hr, id, 'contest', { reason: 'Absent' });
    await refused();
    await act(kossi, id, 'maintain', { reason: 'Présent' });
    await act(hr, id, 'request-correction', { reason: 'Pause' });
    await refused();
    await t.post(`/time-entries/${id}/cancel`, kossi, { version: 1, reason: 'Erreur' }); // 0 h : à confirmer aussi
    await refused();
    expect((await act(hr, id, 'confirm', { version: 2 })).status).toBe(200);
    expect((await close(hr)).status).toBe(200);
  });

  it('clôturer fige tout le mois, sans perdre qui avait confirmé', async () => {
    const id = await confirmed();
    const next = await t.addMember(owner, 'employee');
    const r = await close(hr);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ status: 'closed', canClose: false, canReopen: false, totalMinutes: 240, pendingCount: 0,
      history: [{ type: 'closed', by: 'Kossi Mensah', comment: null }] });
    expect((await recap(owner)).body.canReopen).toBe(true);

    const e = await entry(id);
    expect(e).toMatchObject({ status: 'closed', editable: false, canConfirm: false, canContest: false, durationMinutes: 240 });
    expect(e.history.map((h: { type: string }) => h.type)).toEqual(['submitted', 'confirmed', 'closed']);
    const [row] = await asOwner('select validated_minutes as m, confirmed_by_membership_id as by from worktime.time_entry where id = $1', [id]);
    expect(row).toEqual({ m: 240, by: hr.ctx.membershipId });

    for (const refused of [
      await declare(next),
      await declare(owner, { employeeId: next.employeeId, reason: 'Pas de téléphone' }),
      await act(owner, id, 'request-correction', { reason: 'Erreur' }),
      await act(owner, id, 'contest', { reason: 'Erreur' }),
      await t.post(`/time-entries/${id}/cancel`, kossi, { version: 1, reason: 'Erreur' }),
      await close(owner),
    ]) expect(code(refused)).toEqual([409, 'period_closed']);
    expect(await audits('time_period.close')).toEqual([{ details: { month }, resource_id: expect.any(String) }]);
  });

  it('rouvrir : propriétaire seulement, motif obligatoire, puis nouvelle clôture', async () => {
    const id = await confirmed();
    expect(code(await reopen(owner))).toEqual([409, 'period_not_closed']);
    await close(hr);
    expect(code(await reopen(hr))).toEqual([403, 'permission_denied']);
    expect((await reopen(owner, {})).status).toBe(400);
    expect((await reopen(owner, { reason: '  ' })).status).toBe(400);
    const r = await reopen(owner);
    expect(r.body).toMatchObject({ status: 'open', canClose: true, canReopen: false, totalMinutes: 240,
      history: [{ type: 'closed' }, { type: 'reopened', by: 'Amina Koffi', comment: 'Oubli d\'une prime de nuit' }] });

    // De nouveau confirmées, par la même personne ; il faut encore les renvoyer pour les corriger.
    expect((await entry(id)).status).toBe('confirmed');
    const [row] = await asOwner('select validated_minutes as m, confirmed_by_membership_id as by, closed_at, time_period_id as p from worktime.time_entry where id = $1', [id]);
    expect(row).toEqual({ m: 240, by: hr.ctx.membershipId, closed_at: null, p: null });
    expect((await act(hr, id, 'request-correction', { reason: 'Fin à 13 h' })).status).toBe(200);
    expect(code(await close(hr))).toEqual([409, 'period_has_pending']);
    await t.http.put(`/time-entries/${id}`).set('Authorization', `Bearer ${kossi.token}`).send({ date: lastDay, start: '08:00', end: '13:00', version: 1, reason: 'Corrigé' });
    await act(hr, id, 'confirm', { version: 2 });
    expect((await close(hr)).body).toMatchObject({ status: 'closed', totalMinutes: 300 });
    const e = await entry(id);
    expect(e.history.map((h: { type: string }) => h.type)).toEqual(
      ['submitted', 'confirmed', 'closed', 'reopened', 'correction_requested', 'corrected', 'confirmed', 'closed']);
    expect(e.history[3].comment).toBe('Oubli d\'une prime de nuit');
    expect((await audits('time_period.reopen'))[0].details).toEqual({ month });
  });

  it('un collaborateur archivé ne bloque pas la clôture : ses heures se confirment encore', async () => {
    const id = await declared(kossi);
    expect((await t.post(`/employees/${kossi.employeeId}/archive`, owner)).status).toBe(200);
    expect((await recap(hr)).body.employees.map((e: { id: string }) => e.id)).toContain(kossi.employeeId);
    expect(code(await close(hr))).toEqual([409, 'period_has_pending']);
    expect((await act(hr, id, 'confirm')).status).toBe(200);
    expect((await close(hr)).status).toBe(200);
  });

  it('permissions : ni collaborateur, ni administrateur, ni RH limités à un département', async () => {
    const admin = await t.addMember(owner, 'company_admin');
    const department = await t.addDepartment(owner, 'Atelier');
    const local = await t.addMember(owner, 'hr_manager', { type: 'department', id: department });
    for (const s of [kossi, admin, local]) {
      expect(code(await recap(s))).toEqual([403, 'permission_denied']);
      expect(code(await close(s))).toEqual([403, 'permission_denied']);
      expect(code(await reopen(s))).toEqual([403, 'permission_denied']);
    }
    expect((await t.http.get(`/time-periods/${month}`)).status).toBe(401);
    expect((await audits('access.denied')).map((a) => a.details)).toContainEqual({ permission: 'attendance.close_period', reason: 'out_of_scope', month });
    expect((await t.get('/me', hr)).body.permissions).not.toContain('attendance.reopen_period');
    // La base refuse aussi, sans passer par le service.
    await expect(t.db.withContext(local.ctx, (trx) => sql`select worktime.close_month(${`${month}-01`}::date)`.execute(trx))).rejects.toMatchObject({ code: 'JB046' });
    await expect(t.db.withContext(hr.ctx, (trx) => sql`select worktime.reopen_month(${`${month}-01`}::date, 'x')`.execute(trx))).rejects.toMatchObject({ code: 'JB046' });
  });

  it('isolation : clôturer ou rouvrir ne touche que sa propre entreprise', async () => {
    const id = await confirmed();
    const elsewhere = await t.registerCompany();
    expect((await close(elsewhere)).body).toMatchObject({ status: 'closed', totalMinutes: 0 });
    expect((await recap(elsewhere)).body.employees).toEqual([]);
    expect((await entry(id)).status).toBe('confirmed');
    expect((await recap(owner)).body).toMatchObject({ status: 'open', history: [] });
    await close(owner);
    expect((await reopen(elsewhere)).status).toBe(200);
    expect((await entry(id)).status).toBe('closed');
    const seen = await t.db.withContext(elsewhere.ctx, (trx) => sql<{ n: number }>`select count(*)::integer as n from worktime.time_period_event`.execute(trx));
    expect(seen.rows[0].n).toBe(2);
  });

  it('abonnement bloqué : pas de clôture', async () => {
    await t.setSubscription(owner, 'trialing', new Date(Date.now() - 1000));
    expect(code(await close(owner))).toEqual([402, 'subscription_restricted']);
  });

  it('la base interdit à l\'API de contourner la clôture', async () => {
    const id = await confirmed();
    const run = (q: ReturnType<typeof sql>) => t.db.withContext(owner.ctx, (trx) => q.execute(trx));
    await expect(run(sql`update worktime.time_entry set status = 'closed' where id = ${id}`)).rejects.toMatchObject({ code: '23514' });
    await close(owner);
    await expect(run(sql`update worktime.time_entry set status = 'confirmed' where id = ${id}`)).rejects.toMatchObject({ code: 'JB040' });
    for (const q of [
      sql`update worktime.time_entry set time_period_id = null where id = ${id}`,
      sql`update worktime.time_period set status = 'open', closed_at = null`,
      sql`delete from worktime.time_period`,
      sql`insert into worktime.time_period_event (company_id, time_period_id, event_type, actor_membership_id)
          select company_id, id, 'closed', ${owner.ctx.membershipId} from worktime.time_period`,
      sql`delete from worktime.time_period_event`,
    ]) await expect(run(q)).rejects.toMatchObject({ code: '42501' });
  });

  it('opérations simultanées : jamais de mois clôturé avec des heures en attente', async () => {
    const id = await confirmed();
    for (let i = 0; i < 5; i++) {
      const [closing, contest, extra] = await Promise.all([
        close(hr), act(owner, id, 'contest', { reason: 'Vérifier' }), declare(kossi, { start: '18:00', end: '19:00' }), close(owner),
      ]);
      expect([200, 409]).toContain(closing.status);
      expect([200, 409]).toContain(contest.status);
      expect([201, 409]).toContain(extra.status);
      const state = (await recap(owner)).body;
      const [{ closed, open }] = await asOwner<{ closed: number; open: number }>(`select (count(*) filter (where status = 'closed'))::integer as closed,
        (count(*) filter (where status <> 'closed'))::integer as open from worktime.time_entry where company_id = $1`, [owner.ctx.companyId]);
      if (state.status === 'closed') { expect(state.pendingCount).toBe(0); expect(open).toBe(0); await reopen(owner); } else expect(closed).toBe(0);
      // Remise en état pour le tour suivant.
      if ((await entry(id)).status === 'disputed') expect((await act(hr, id, 'confirm')).status).toBe(200);
      if (extra.status === 201) {
        await t.post(`/time-entries/${extra.body.id}/cancel`, kossi, { version: 1, reason: 'Tour suivant' });
        await act(hr, extra.body.id, 'confirm', { version: 2 });
      }
    }
  });
});
