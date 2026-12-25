import { sql } from 'kysely';
import { asOwner, createTestApp, Session, TestApp } from './helpers';

/** Jour situé `n` jours avant aujourd'hui (les entreprises de test sont à l'heure UTC). */
const day = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);
type Member = Session & { employeeId: string };

describe('Déclaration des heures', () => {
  let t: TestApp;
  let owner: Session;
  let kossi: Member;
  beforeAll(async () => { t = await createTestApp(); });
  beforeEach(async () => { owner = await t.registerCompany(); kossi = await t.addMember(owner, 'employee'); });
  afterAll(async () => { await t.app.close(); });

  const declare = (s: Session, body: object = {}) =>
    t.post('/time-entries', s, { date: day(1), start: '08:30', end: '17:00', breakMinutes: 60, ...body });
  const correct = (s: Session, id: string, body: object = {}) =>
    t.http.put(`/time-entries/${id}`).set('Authorization', `Bearer ${s.token}`)
      .send({ date: day(1), start: '09:00', end: '17:00', breakMinutes: 60, version: 1, ...body });
  const list = (s: Session, query = `from=${day(7)}&to=${day(0)}`) => t.get(`/time-entries?${query}`, s);
  const declared = async (s: Session, body: object = {}) => {
    const r = await declare(s, body);
    expect(r.status).toBe(201);
    return r.body;
  };
  const field = (r: { status: number; body: { fields?: object[] } }) => { expect(r.status).toBe(400); return r.body.fields![0]; };
  const setStatus = (id: string, status: string) => asOwner('update worktime.time_entry set status = $2 where id = $1', [id, status]);
  const reportsTo = (employeeId: string, manager: Member) => asOwner(
    'insert into org.reporting_line (company_id, employee_id, manager_employee_id) values ($1, $2, $3)', [owner.ctx.companyId, employeeId, manager.employeeId]);
  const closeMonth = (from: string, to: string) => asOwner(
    `insert into worktime.time_period (company_id, period, status, closed_at) values ($1, daterange($2, $3, '[]'), 'closed', now())`, [owner.ctx.companyId, from, to]);

  it('exige un jeton', async () => {
    expect((await t.http.get('/time-entries')).status).toBe(401);
    expect((await t.http.post('/time-entries').send({})).status).toBe(401);
  });

  it('calcule la durée, garde l\'original et totalise la semaine', async () => {
    const e = await declared(kossi, { activity: ' Chantier A ', comment: 'Livraison' });
    expect(e).toMatchObject({
      date: day(1), start: '08:30', end: '17:00', endsNextDay: false, breakMinutes: 60, durationMinutes: 450, status: 'submitted', version: 1,
      activity: 'Chantier A', comment: 'Livraison', onBehalf: false, submittedBy: 'Kossi Mensah', editable: true, cancelled: false,
      timezone: 'Africa/Lome', employee: { id: kossi.employeeId },
    });
    expect(e.history).toHaveLength(1);
    await declared(kossi, { date: day(2), start: '08:00', end: '12:00', breakMinutes: 0 });
    const r = await list(kossi);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ employeeId: kossi.employeeId, declaredMinutes: 690 });
    expect(r.body.items.map((i: { date: string }) => i.date)).toEqual([day(2), day(1)]);
  });

  it('refuse une durée envoyée par le client', async () => {
    expect((await declare(kossi, { durationMinutes: 900 })).status).toBe(400);
    expect((await declare(kossi, { breakMinutes: null })).status).toBe(400);
    expect((await declare(kossi, { start: '8h30' })).status).toBe(400);
    expect((await declare(kossi, { date: '2026-02-30' })).status).toBe(400);
  });

  it('nuit : une fin avant le début est celle du lendemain, rattachée au jour de début', async () => {
    const e = await declared(kossi, { date: day(2), start: '22:00', end: '06:00', breakMinutes: 30 });
    expect(e).toMatchObject({ date: day(2), start: '22:00', end: '06:00', endsNextDay: true, durationMinutes: 450 });
  });

  it('limites : 16 h, 31 jours, jamais dans le futur, pause plus courte que la plage', async () => {
    expect(field(await declare(kossi, { date: day(2), start: '08:00', end: '00:01' }))).toEqual({ field: 'end', rules: ['maxSpan'] });
    expect(field(await declare(kossi, { date: day(2), start: '08:00', end: '08:00' }))).toEqual({ field: 'end', rules: ['maxSpan'] });
    expect(field(await declare(kossi, { date: day(32) }))).toEqual({ field: 'date', rules: ['tooOld'] });
    expect(field(await declare(kossi, { date: day(-1) }))).toEqual({ field: 'date', rules: ['notInFuture'] });
    expect(field(await declare(kossi, { start: '08:00', end: '09:00', breakMinutes: 60 }))).toEqual({ field: 'breakMinutes', rules: ['shorterThanSpan'] });
    // Poste de nuit commencé hier et qui finirait dans le futur.
    const soon = new Date(Date.now() + 3 * 3600_000);
    const start = new Date(soon.getTime() - 6 * 3600_000);
    const hm = (d: Date) => d.toISOString().slice(11, 16);
    expect(field(await declare(kossi, { date: start.toISOString().slice(0, 10), start: hm(start), end: hm(soon), breakMinutes: 0 })))
      .toEqual({ field: 'end', rules: ['notInFuture'] });
    await declared(kossi, { date: day(31), start: '08:00', end: '00:00', breakMinutes: 0 });
    expect((await list(kossi, `from=${day(31)}&to=${day(31)}`)).body.declaredMinutes).toBe(960);
  });

  it('« aujourd\'hui » est celui de l\'entreprise, pas celui du serveur', async () => {
    // Fuseau où il est environ midi demain ou hier selon l'heure du test : la date locale diffère de la date UTC.
    const hour = new Date().getUTCHours();
    const zone = hour >= 12 ? 'Etc/GMT-14' : 'Etc/GMT+12';
    await asOwner('update platform.company set default_timezone = $2 where id = $1', [owner.ctx.companyId, zone]);
    const shift = hour >= 12 ? -1 : 1; // jour local = UTC + 1 ou UTC − 1
    const local = day(shift);
    expect(field(await declare(kossi, { date: day(shift - 1), start: '00:00', end: '00:01', breakMinutes: 0 }))).toEqual({ field: 'date', rules: ['notInFuture'] });
    expect(await declared(kossi, { date: local, start: '00:00', end: '00:01', breakMinutes: 0 })).toMatchObject({ date: local, timezone: zone });
  });

  it('changement d\'heure : durée réelle', async () => {
    const minutes = async (date: string, zone: string) => (await asOwner<{ m: number }>(
      `select (extract(epoch from o_ended_at - o_started_at) / 60)::int as m from worktime.shift_bounds($1, '22:00', '06:00', $2)`, [date, zone]))[0].m;
    expect(await minutes('2026-03-28', 'Europe/Paris')).toBe(420);
    expect(await minutes('2026-10-24', 'Europe/Paris')).toBe(540);
    expect(await minutes('2026-10-24', 'Africa/Lome')).toBe(480);
  });

  it('refuse deux déclarations sur la même plage, même envoyées en même temps', async () => {
    await declared(kossi, { date: day(3), start: '22:00', end: '06:00' });
    const r = await declare(kossi, { date: day(2), start: '05:00', end: '09:00', breakMinutes: 0 });
    expect([r.status, r.body.code]).toEqual([409, 'time_entry_overlap']);
    await declared(kossi, { date: day(2), start: '06:00', end: '09:00', breakMinutes: 0 });
    const both = await Promise.all([declare(kossi), declare(kossi), declare(kossi)]);
    expect(both.map((x) => x.status).sort()).toEqual([201, 409, 409]);
    // Un autre collaborateur peut travailler aux mêmes heures.
    await declared(await t.addMember(owner, 'employee'));
  });

  it('correction : nouvelle version, l\'ancienne reste lisible', async () => {
    const e = await declared(kossi);
    const r = await correct(kossi, e.id, { date: day(2), end: '18:00' });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ date: day(2), start: '09:00', end: '18:00', durationMinutes: 480, version: 2, status: 'submitted' });
    expect(r.body.history.map((h: { type: string; hours: { start: string; durationMinutes: number } }) => [h.type, h.hours.start, h.hours.durationMinutes]))
      .toEqual([['submitted', '08:30', 450], ['corrected', '09:00', 480]]);
    expect((await list(kossi)).body.declaredMinutes).toBe(480);
  });

  it('correction : refuse une version périmée et deux corrections simultanées', async () => {
    const e = await declared(kossi);
    const both = await Promise.all([correct(kossi, e.id), correct(kossi, e.id, { start: '10:00' })]);
    expect(both.map((x) => x.status).sort()).toEqual([200, 409]);
    expect(both.find((x) => x.status === 409)!.body.code).toBe('time_entry_changed');
  });

  it('au-delà de 31 jours : RH et propriétaire seulement, pour un autre et avec un motif', async () => {
    const hr = await t.addMember(owner, 'hr_manager');
    const chief = await t.addMember(owner, 'team_leader');
    await reportsTo(kossi.employeeId, chief);
    const old = { date: day(90), employeeId: kossi.employeeId, reason: 'Oubli' };
    const tooOld = { field: 'date', rules: ['tooOld'] };
    expect(field(await declare(chief, old))).toEqual(tooOld);
    expect(field(await declare(hr, { ...old, reason: undefined }))).toEqual({ field: 'reason', rules: ['requiredOnBehalf'] });
    const e = await declared(hr, old);
    await declared(owner, { ...old, date: day(400) });
    expect((await correct(owner, e.id, { date: day(91), reason: 'Veille' })).status).toBe(200);
    expect(field(await declare(owner, { date: day(32) }))).toEqual(tooOld); // ses propres heures
    // RH d'un département : limite levée pour ses collaborateurs seulement.
    const department = await t.addDepartment(owner, 'Atelier');
    const local = await t.addMember(owner, 'hr_manager', { type: 'department', id: department });
    const inside = await t.addEmployee(owner, { departmentId: department });
    await declared(local, { ...old, employeeId: inside });
    expect((await declare(local, { ...old, date: day(95) })).status).toBe(404);
    await closeMonth(day(100), day(80));
    expect((await declare(hr, { ...old, date: day(85) })).body.code).toBe('period_closed');
  });

  it('correction : le jour d\'origine reste permis après 31 jours', async () => {
    const e = await declared(kossi, { date: day(31) });
    // Simule une déclaration plus ancienne, sans passer par l'API.
    await asOwner(`alter table worktime.time_entry_version disable trigger user`);
    await asOwner(`update worktime.time_entry_version set started_at = started_at - interval '5 days', ended_at = ended_at - interval '5 days' where time_entry_id = $1`, [e.id]);
    await asOwner(`alter table worktime.time_entry_version enable trigger user`);
    await asOwner(`update worktime.time_entry set work_date = work_date - 5, started_at = started_at - interval '5 days', ended_at = ended_at - interval '5 days' where id = $1`, [e.id]);
    expect(field(await correct(kossi, e.id, { date: day(35) }))).toEqual({ field: 'date', rules: ['tooOld'] });
    expect((await correct(kossi, e.id, { date: day(36) })).status).toBe(200);
  });

  it('annulation : 0 h avec un motif, plage libérée, rien d\'effacé', async () => {
    const e = await declared(kossi);
    expect((await t.post(`/time-entries/${e.id}/cancel`, kossi, { version: 1 })).status).toBe(400);
    const r = await t.post(`/time-entries/${e.id}/cancel`, kossi, { version: 1, reason: 'Mauvais jour' });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ cancelled: true, durationMinutes: 0, start: '08:30', end: '17:00', reason: 'Mauvais jour', version: 2 });
    expect(r.body.history[0].hours).toMatchObject({ durationMinutes: 450, cancelled: false });
    const again = await t.post(`/time-entries/${e.id}/cancel`, kossi, { version: 2, reason: 'Encore' });
    expect([again.status, again.body.code]).toEqual([409, 'time_entry_not_editable']);
    await declared(kossi);
    // La remettre créerait un chevauchement.
    expect((await correct(kossi, e.id, { version: 2 })).body.code).toBe('time_entry_overlap');
    expect((await list(kossi)).body.declaredMinutes).toBe(450);
  });

  it('heures confirmées ou mois clôturé : plus aucune modification', async () => {
    const e = await declared(kossi);
    await setStatus(e.id, 'confirmed');
    for (const r of [await correct(kossi, e.id), await t.post(`/time-entries/${e.id}/cancel`, kossi, { version: 1, reason: 'Erreur' })]) {
      expect([r.status, r.body.code]).toEqual([409, 'time_entry_not_editable']);
    }
    expect((await t.get(`/time-entries/${e.id}`, kossi)).body.editable).toBe(false);

    const open = await declared(kossi, { date: day(5) });
    const later = await declared(kossi, { date: day(3) });
    await closeMonth(day(6), day(4));
    const refused = [
      await declare(kossi, { date: day(4) }),
      await correct(kossi, open.id, { date: day(5) }),
      await correct(kossi, open.id, { date: day(2) }), // sortir du mois clôturé
      await correct(kossi, later.id, { date: day(4) }), // y entrer
    ];
    expect(refused.map((r) => [r.status, r.body.code])).toEqual(Array(4).fill([409, 'period_closed']));
    expect((await t.get(`/time-entries/${open.id}`, kossi)).body.editable).toBe(false);
    expect((await correct(kossi, later.id, { date: day(3) })).status).toBe(200);
  });

  it('réponse à une contestation : motif obligatoire, puis état « corrigée »', async () => {
    const e = await declared(kossi);
    for (const status of ['disputed', 'correction_requested']) {
      await setStatus(e.id, status);
      const version = status === 'disputed' ? 1 : 2;
      expect(field(await correct(kossi, e.id, { version }))).toEqual({ field: 'reason', rules: ['required'] });
      const r = await correct(kossi, e.id, { version, reason: 'Heure de fin rectifiée' });
      expect(r.body).toMatchObject({ status: 'corrected', version: version + 1, reason: 'Heure de fin rectifiée' });
    }
  });

  it('au nom d\'un collaborateur : responsable direct, RH ou propriétaire, avec motif et mention visible', async () => {
    const chief = await t.addMember(owner, 'team_leader');
    const body = { employeeId: kossi.employeeId };
    expect((await declare(chief, { ...body, reason: 'Sans téléphone' })).status).toBe(404); // pas encore son responsable
    await reportsTo(kossi.employeeId, chief);
    expect(field(await declare(chief, body))).toEqual({ field: 'reason', rules: ['requiredOnBehalf'] });
    const e = await declared(chief, { ...body, reason: 'Sans téléphone' });
    expect(e).toMatchObject({ onBehalf: true, submittedBy: 'Kossi Mensah', reason: 'Sans téléphone', employee: { id: kossi.employeeId } });
    expect((await t.get(`/time-entries/${e.id}`, kossi)).body).toMatchObject({ onBehalf: true, reason: 'Sans téléphone' });
    expect((await correct(kossi, e.id)).body).toMatchObject({ onBehalf: false, version: 2 });
    expect(field(await correct(owner, e.id, { version: 2 }))).toEqual({ field: 'reason', rules: ['requiredOnBehalf'] });
    expect((await correct(owner, e.id, { version: 2, reason: 'Relevé papier' })).body).toMatchObject({ onBehalf: true, submittedBy: 'Amina Koffi' });

    const withoutAccount = await t.addEmployee(owner);
    const hr = await t.addMember(owner, 'hr_manager');
    await declared(hr, { employeeId: withoutAccount, reason: 'Sans téléphone' });
    const audit = await t.db.withContext(owner.ctx, (trx) => trx.selectFrom('audit.audit_log').select(['action', 'actor_membership_id'])
      .where('action', 'like', 'time_entry.%').orderBy('id').execute());
    expect(audit.map((a) => a.action)).toEqual(['time_entry.declare', 'time_entry.correct', 'time_entry.declare']);
    const archived = await t.addEmployee(owner, { status: 'archived' });
    expect((await declare(owner, { employeeId: archived, reason: 'Oubli' })).body.code).toBe('employee_archived');
  });

  it('permissions : ses propres heures seulement, et jamais sans le droit de déclarer', async () => {
    const e = await declared(kossi);
    const ama = await t.addMember(owner, 'employee');
    for (const r of [
      await list(ama, `from=${day(7)}&to=${day(0)}&employeeId=${kossi.employeeId}`),
      await t.get(`/time-entries/${e.id}`, ama),
      await declare(ama, { employeeId: kossi.employeeId, reason: 'Pour lui' }),
      await correct(ama, e.id, { reason: 'Pour lui' }),
      await t.post(`/time-entries/${e.id}/cancel`, ama, { version: 1, reason: 'Pour lui' }),
    ]) expect(r.status).toBe(404);
    const denials = await asOwner(`select 1 from audit.audit_log where action = 'access.denied' and actor_membership_id = $1`, [ama.ctx.membershipId]);
    expect(denials).toHaveLength(5);

    const admin = await t.addMember(owner, 'company_admin'); // consultation seule
    expect((await list(admin, `from=${day(7)}&to=${day(0)}&employeeId=${kossi.employeeId}`)).body).toMatchObject({ declaredMinutes: 450, items: [{ editable: false }] });
    expect((await declare(admin, { employeeId: kossi.employeeId, reason: 'Pour lui' })).body.code).toBe('permission_denied');
    // Le propriétaire est aussi un collaborateur ; un RH qui n'en a pas le rôle ne déclare pas ses propres heures.
    expect((await declare(owner)).body).toMatchObject({ onBehalf: false, submittedBy: 'Amina Koffi' });
    const hr = await t.addMember(owner, 'hr_manager');
    expect((await declare(hr)).body.code).toBe('permission_denied');
    expect((await declare(hr, { employeeId: hr.employeeId, reason: 'Contournement' })).body.code).toBe('permission_denied');
  });

  it('isolation : rien n\'est visible ni modifiable depuis une autre entreprise', async () => {
    const e = await declared(kossi);
    const other = await t.registerCompany();
    expect((await t.get(`/time-entries/${e.id}`, other)).status).toBe(404);
    expect((await list(other, `from=${day(7)}&to=${day(0)}&employeeId=${kossi.employeeId}`)).status).toBe(404);
    expect((await correct(other, e.id, { reason: 'Intrusion' })).status).toBe(404);
    expect((await declare(other, { employeeId: kossi.employeeId, reason: 'Intrusion' })).status).toBe(404);
    const seen = await t.db.withContext(other.ctx, (trx) => sql`select 1 from worktime.time_entry_version`.execute(trx));
    expect(seen.rows).toHaveLength(0);
  });

  it('abonnement expiré : tout est bloqué', async () => {
    await t.setSubscription(owner, 'expired');
    expect((await declare(kossi)).status).toBe(402);
    expect((await list(kossi)).status).toBe(402);
  });

  it('intervalle de consultation borné', async () => {
    expect(field(await list(kossi, `from=${day(0)}&to=${day(1)}`))).toEqual({ field: 'to', rules: ['notBeforeFrom'] });
    expect(field(await list(kossi, `from=${day(62)}&to=${day(0)}`))).toEqual({ field: 'to', rules: ['maxRange'] });
    expect((await list(kossi, `from=${day(61)}&to=${day(0)}`)).status).toBe(200);
  });

  it('la base refuse à l\'API de supprimer, réécrire ou inventer des heures', async () => {
    const e = await declared(kossi);
    const run = (q: ReturnType<typeof sql>) => t.db.withContext(owner.ctx, (trx) => q.execute(trx));
    for (const q of [
      sql`delete from worktime.time_entry where id = ${e.id}`,
      sql`update worktime.time_entry set declared_minutes = 900 where id = ${e.id}`,
      sql`update worktime.time_entry_version set worked_minutes = 900 where time_entry_id = ${e.id}`,
      sql`delete from worktime.time_entry_event where time_entry_id = ${e.id}`,
      sql`insert into worktime.time_period (company_id, period) values (${owner.ctx.companyId}, daterange('2026-01-01', '2026-02-01'))`,
    ]) await expect(run(q)).rejects.toMatchObject({ code: '42501' });
    // Une déclaration sans version, et « corrigée » sans nouvelle version.
    await expect(run(sql`insert into worktime.time_entry (company_id, employee_id, work_date, started_at, ended_at)
      values (${owner.ctx.companyId}, ${kossi.employeeId}, current_date - 9, now() - interval '9 days', now() - interval '8 days 20 hours')`)).rejects.toMatchObject({ code: '23503' });
    await setStatus(e.id, 'disputed');
    await expect(run(sql`update worktime.time_entry set status = 'corrected' where id = ${e.id}`)).rejects.toMatchObject({ code: 'JB041' });
  });
});
