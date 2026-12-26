import { sql } from 'kysely';
import { DbService } from '../src/database/db.service';
import { LeaveCreditService } from '../src/leave/leave-credit.service';
import { asOwner, createTestApp, Session, TestApp } from './helpers';

type Member = Session & { employeeId: string };
interface Movement { type: string; days: number; date: string; reason: string | null }

const DAY = 86_400_000;
const iso = (d: number) => new Date(d).toISOString().slice(0, 10);
const today = Date.parse(iso(Date.now())); // fuseau de l'entreprise de test : UTC
const y = new Date(today).getUTCFullYear();
const m = new Date(today).getUTCMonth();
const lastMonthEnd = Date.UTC(y, m, 0);
const lastMonth = iso(lastMonthEnd).slice(0, 7);
const year = y - 1; // dernière année terminée
/** Part d'un crédit de 2,5 jours pour `days` jours de présence sur `whole`. */
const share = (days: number, whole: number) => (days >= whole ? 2.5 : Math.round((2.5 * days / whole) * 2) / 2);

describe('Congés : fin d\'année, départ, récapitulatif du mois', () => {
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
    types = Object.fromEntries((await t.get('/leave/types', kossi)).body.items.map((x: { id: string; name: string }) => [x.name, x.id]));
    // Tous les jours comptent : les résultats ne dépendent pas de la date du test.
    await t.http.put('/leave/settings').set('Authorization', `Bearer ${owner.token}`).send({ workingDays: [1, 2, 3, 4, 5, 6, 7] });
    await setPaid({ daysPerMonth: null });
  });
  afterAll(async () => { await t.app.close(); });

  const code = (r: { status: number; body: { code?: string } }) => [r.status, r.body.code];
  const setPaid = (b: object) => t.patch(`/leave/types/${types['Congé payé']}`, owner, b);
  const account = async (id = kossi.employeeId, s: Session = hr) => (await t.get(`/leave/balances?employeeId=${id}`, s)).body as { canAdjust: boolean; balances: { days: number }[]; movements: Movement[] };
  const paid = async (id?: string) => (await account(id)).balances[0].days;
  const adjust = (days: number, id = kossi.employeeId, s: Session = hr) => t.post('/leave/balances/adjust', s, { employeeId: id, typeId: types['Congé payé'], days, reason: 'Solde de départ' });
  const audits = (action: string) => asOwner<{ details: Record<string, unknown> }>(
    'select details from audit.audit_log where company_id = $1 and action = $2 order by id', [owner.ctx.companyId, action]);
  /** Mouvement daté du passé, impossible à créer par l'API. */
  const past = (id: string, days: number, date: string, type = 'adjustment') => asOwner(
    `insert into absence.leave_ledger_entry (company_id, employee_id, leave_type_id, entry_type, quantity, effective_on, reason) values ($1, $2, $3, $4, $5, $6, 'Reprise')`,
    [owner.ctx.companyId, id, types['Congé payé'], type, days, date]);
  /** Absence accordée, saisie par les RH pour un autre. */
  const record = async (start: number, end: number, b: object = {}): Promise<string> => {
    const r = await t.post('/leave/requests', hr, { typeId: types['Congé payé'], employeeId: kossi.employeeId, start: iso(start), end: iso(end), comment: 'Saisie', ...b });
    expect([r.status, r.body.status]).toEqual([201, 'approved']);
    return r.body.id;
  };
  const status = async (id: string) => (await t.get(`/leave/requests/${id}`, hr)).body.status;

  describe('fin d\'année', () => {
    const list = (s: Session = hr, q = '', n = year) => t.get(`/leave/year-end/${n}${q}`, s);
    const limit = (s: Session, b: object = {}, n = year) => t.post(`/leave/year-end/${n}`, s,
      { typeId: types['Congé payé'], keepDays: 30, employeeIds: [kossi.employeeId], reason: 'Report limité à 30 jours', ...b });
    const line = async (id = kossi.employeeId, q = '?keepDays=30') => (await list(hr, q)).body.types[0].employees.find((e: { id: string }) => e.id === id);

    it('tout est reporté d\'office ; l\'écran montre le solde au 31 décembre et ce qui dépasse', async () => {
      await past(kossi.employeeId, 34, `${year}-12-31`);
      await past(kossi.employeeId, 5, `${y}-01-02`); // après l'année : hors du solde de fin d'année
      expect((await list()).body).toMatchObject({ year, types: [{ name: 'Congé payé', ended: true }] });
      expect(await line(undefined, '')).toMatchObject({ firstName: 'Kossi', days: 34, excess: 0 });
      expect(await line()).toMatchObject({ days: 34, excess: 4 });
      expect(await paid()).toBe(39); // consulter ne retire rien
    });

    it('retire les jours au-delà du maximum, seulement aux personnes choisies, une seule fois', async () => {
      const spared = await t.addEmployee(owner);
      for (const id of [kossi.employeeId, spared]) await past(id, 34, `${year}-12-31`);
      expect((await limit(hr)).status).toBe(200);
      expect(await paid()).toBe(30);
      expect(await paid(spared)).toBe(34);
      expect((await account()).movements[0]).toMatchObject({ type: 'expiry', days: -4, date: `${year}-12-31`, reason: 'Report limité à 30 jours' });
      expect((await limit(hr)).status).toBe(200); // relancé : plus rien à retirer
      expect(await paid()).toBe(30);
      expect(await audits('leave.carry_over_limit')).toMatchObject([{ details: { year, keepDays: 30, employees: 1 } }, { details: { employees: 0 } }]);
    });

    it('ne retire jamais plus que le solde actuel', async () => {
      await past(kossi.employeeId, 34, `${year}-12-31`);
      await past(kossi.employeeId, -32, `${y}-01-02`);
      expect((await line()).excess).toBe(2);
      await limit(hr, { keepDays: 0 });
      expect(await paid()).toBe(0);
    });

    it('deux retraits simultanés ne comptent qu\'une fois', async () => {
      await past(kossi.employeeId, 34, `${year}-12-31`);
      const rs = await Promise.all([limit(hr), limit(owner), limit(hr)]);
      expect(rs.map((r) => r.status)).toEqual([200, 200, 200]);
      expect(await paid()).toBe(30);
    });

    it('refuse une année en cours, ou dont décembre n\'est pas encore crédité', async () => {
      expect((await list(hr, '', y)).body.types[0].ended).toBe(false);
      expect(code(await limit(hr, {}, y))).toEqual([409, 'year_not_ended']);
      await setPaid({ daysPerMonth: 2.5 });
      await asOwner('update absence.leave_type set credited_until = $2 where id = $1', [types['Congé payé'], `${year}-11-30`]);
      expect(code(await limit(hr))).toEqual([409, 'year_not_ended']);
    });

    it('refuse une demande incomplète ou un type sans solde', async () => {
      for (const bad of [{ keepDays: -1 }, { keepDays: 1.234 }, { employeeIds: [] }, { reason: ' ' }, { typeId: types['Maladie'] }])
        expect(code(await limit(hr, bad))).toEqual([400, 'validation_error']);
      expect((await list(hr, '', 1999)).status).toBe(400);
    });

    it('RH et propriétaire seulement ; rien ne passe d\'une entreprise à l\'autre', async () => {
      await past(kossi.employeeId, 34, `${year}-12-31`);
      for (const s of [kossi, await t.addMember(owner, 'company_admin'), await t.addLeader(owner)]) {
        expect((await list(s)).status).toBe(403);
        expect((await limit(s)).status).toBe(403);
      }
      const other = await t.registerCompany();
      expect((await list(other)).body.types[0].employees.map((e: { id: string }) => e.id)).not.toContain(kossi.employeeId);
      expect((await limit(other)).status).toBe(400); // type inconnu chez eux
      const theirs = (await t.get('/leave/types', other)).body.items[0].id;
      expect((await limit(other, { typeId: theirs })).status).toBe(200); // collaborateur inconnu : rien n'est écrit
      expect(await paid()).toBe(34);
    });

    it('l\'API ne peut pas retirer de jours sans passer par la base', async () => {
      await expect(t.app.get(DbService).withContext(hr.ctx, (trx) => sql`insert into absence.leave_ledger_entry (company_id, employee_id, leave_type_id, entry_type, quantity, effective_on, reason, created_by_membership_id)
        values (${owner.ctx.companyId}, ${kossi.employeeId}, ${types['Congé payé']}, 'expiry', -4, ${`${year}-12-31`}, 'x', ${hr.ctx.membershipId})`.execute(trx))).rejects.toMatchObject({ code: '42501' });
    });
  });

  describe('départ d\'un collaborateur', () => {
    const preview = (q = '', id = kossi.employeeId, s: Session = hr) => t.get(`/employees/${id}/departure${q}`, s);
    const leave = (b: object = {}, id = kossi.employeeId, s: Session = hr) => t.post(`/employees/${id}/archive`, s, b);
    const back = (id = kossi.employeeId) => t.post(`/employees/${id}/restore`, hr);

    it('solde final : mois en cours au prorata, identique à l\'aperçu', async () => {
      await setPaid({ daysPerMonth: 2.5 });
      await adjust(10);
      const expected = 10 + share(new Date(today).getUTCDate(), new Date(Date.UTC(y, m + 1, 0)).getUTCDate());
      const p = await preview();
      expect(p.status).toBe(200);
      expect(p.body).toEqual({ leftOn: iso(today), pendingRequests: 0, futureAbsences: 0, balances: [{ typeId: types['Congé payé'], name: 'Congé payé', days: expected }] });
      expect(await paid()).toBe(10); // l'aperçu n'écrit rien
      expect((await leave()).status).toBe(200);
      expect(await paid()).toBe(expected);
      // Les tout premiers jours du mois, la part arrondie est nulle : aucun mouvement.
      if (expected > 10) expect((await account()).movements[0]).toMatchObject({ type: 'departure', days: expected - 10, date: iso(today), reason: null });
    });

    it('sans date : aujourd\'hui si la personne a commencé, la veille de son arrivée sinon', async () => {
      await setPaid({ daysPerMonth: 2.5 });
      for (const [hiredOn, leftOn] of [[`${lastMonth}-01`, iso(today)], [iso(today), iso(today)], [iso(today + 40 * DAY), null]] as const) {
        const id = await t.addEmployee(owner, { hiredOn });
        await adjust(10, id);
        const p = (await preview('', id)).body;
        expect([hiredOn, p.leftOn]).toEqual([hiredOn, leftOn]);
        if (leftOn) expect(p).toEqual((await preview(`?leftOn=${leftOn}`, id)).body);
        expect((await leave({}, id)).status).toBe(200);
        expect((await t.get(`/employees/${id}`, hr)).body.leftOn).toBe(leftOn);
        expect(p.balances[0].days).toBe(await paid(id)); // l'aperçu annonce le solde réellement écrit
      }
    });

    it('départ daté du mois précédent : le crédit reçu en trop est retiré', async () => {
      await setPaid({ daysPerMonth: 2.5 });
      await past(kossi.employeeId, 2.5, iso(lastMonthEnd), 'accrual');
      const q = `?leftOn=${lastMonth}-10`;
      const expected = share(10, new Date(lastMonthEnd).getUTCDate());
      expect((await preview(q)).body.balances[0].days).toBe(expected);
      await leave({ leftOn: `${lastMonth}-10` });
      expect(await paid()).toBe(expected);
    });

    it('annule les demandes en attente et les absences d\'après le départ, garde celles d\'avant', async () => {
      await adjust(30);
      const before = await record(today - 9 * DAY, today - 8 * DAY); // 2 jours pris
      const across = await record(today - DAY, today + 3 * DAY); // 5 jours, dont 3 après le départ
      const after = await record(today + 10 * DAY, today + 13 * DAY); // 4 jours rendus
      const asked = (await t.post('/leave/requests', kossi, { typeId: types['Permission'], start: iso(today + 20 * DAY), end: iso(today + 20 * DAY) })).body.id;
      expect(await paid()).toBe(19);
      expect((await preview()).body).toMatchObject({ pendingRequests: 1, futureAbsences: 1, balances: [{ days: 26 }] });
      expect((await leave()).status).toBe(200);
      expect(await paid()).toBe(26);
      expect(await Promise.all([before, across, after, asked].map(status))).toEqual(['approved', 'approved', 'canceled', 'canceled']);
      expect((await t.get(`/leave/requests/${after}`, hr)).body.history.at(-1)).toMatchObject({ type: 'canceled', comment: 'Départ' });
      expect((await t.get('/leave/todo', hr)).body.toReview).toBe(0);
      expect((await t.get(`/leave/absences?from=${iso(today)}&to=${iso(today + 30 * DAY)}`, hr)).body.items).toEqual([]);
    });

    it('un accord et un départ simultanés ne se bloquent pas, et le solde reste juste', async () => {
      for (let i = 0; i < 5; i++) {
        const who = await t.addMember(owner, 'employee');
        await adjust(30, who.employeeId);
        const day = iso(today + 10 * DAY);
        const id = (await t.post('/leave/requests', who, { typeId: types['Congé payé'], start: day, end: day })).body.id;
        const [decided, left] = await Promise.all([t.post(`/leave/requests/${id}/approve`, owner, {}), leave({}, who.employeeId)]);
        expect([200, 409]).toContain(decided.status);
        expect(left.status).toBe(200);
        expect(await status(id)).toBe('canceled');
        expect(await paid(who.employeeId)).toBe(30);
      }
    });

    it('réintégré le mois même : le solde revient, le mois sera crédité en entier ; un nouveau départ recompte juste', async () => {
      await setPaid({ daysPerMonth: 2.5 });
      await adjust(10);
      await leave();
      const final = await paid();
      expect((await back()).status).toBe(200);
      expect(await paid()).toBe(10);
      await leave();
      expect(await paid()).toBe(final);
      await back();
      expect(await paid()).toBe(10);
      await asOwner('update absence.leave_type set credited_until = $2 where id = $1', [types['Congé payé'], iso(Date.UTC(y, m - 1, 0))]);
      await t.app.get(LeaveCreditService).run();
      expect(await paid()).toBe(12.5);
    });

    it('réintégré un autre mois : le solde de départ reste', async () => {
      await setPaid({ daysPerMonth: 2.5 });
      await leave();
      const final = await paid();
      await asOwner('update hr.employee set archived_at = archived_at - interval \'2 months\' where id = $1', [kossi.employeeId]);
      expect((await back()).status).toBe(200);
      expect(await paid()).toBe(final);
    });

    it('le solde final se corrige encore, par exemple une fois payé', async () => {
      await adjust(6);
      await leave();
      expect((await account()).canAdjust).toBe(true);
      expect((await adjust(-6)).status).toBe(200);
      expect(await paid()).toBe(0);
    });

    it('jamais commencé : aucun crédit, aucune date', async () => {
      await setPaid({ daysPerMonth: 2.5 });
      const future = await t.addEmployee(owner, { hiredOn: iso(today + 40 * DAY) });
      expect((await preview('', future)).body).toMatchObject({ leftOn: null, balances: [{ days: 0 }] });
      expect((await leave({}, future)).body.leftOn).toBeNull();
      expect(await paid(future)).toBe(0);
    });

    it('refuse une date à venir, avant l\'arrivée, ou une fiche déjà archivée', async () => {
      const recent = await t.addEmployee(owner, { hiredOn: iso(today - 5 * DAY) });
      expect(code(await preview(`?leftOn=${iso(today + DAY)}`))).toEqual([400, 'validation_error']);
      expect(code(await preview(`?leftOn=${iso(today - 6 * DAY)}`, recent))).toEqual([400, 'validation_error']);
      await leave();
      expect(code(await preview())).toEqual([409, 'employee_archived']);
    });

    it('réservé à qui archive ; les soldes ne sont montrés qu\'à qui les gère ; rien d\'une autre entreprise', async () => {
      const admin = await t.addMember(owner, 'company_admin');
      expect((await preview('', kossi.employeeId, admin)).body).toMatchObject({ pendingRequests: 0, balances: null });
      expect((await preview('', hr.employeeId, kossi)).status).toBe(403);
      expect((await preview('', kossi.employeeId, await t.registerCompany())).status).toBe(404);
    });
  });

  describe('récapitulatif du mois', () => {
    const recap = async (s: Session = hr) => (await t.get(`/time-periods/${lastMonth}`, s)).body;
    const row = async (id = kossi.employeeId) => (await recap()).employees.find((e: { id: string }) => e.id === id);
    const close = () => t.post(`/time-periods/${lastMonth}/close`, hr);

    it('jours d\'absence par type, seulement ceux du mois', async () => {
      await record(lastMonthEnd - DAY, lastMonthEnd + 2 * DAY); // 2 jours sur 4 dans le mois
      await record(lastMonthEnd - 5 * DAY, lastMonthEnd - 5 * DAY, { endHalf: true });
      await record(lastMonthEnd - 9 * DAY, lastMonthEnd - 8 * DAY, { typeId: types['Congé sans solde'] });
      const refused = await record(lastMonthEnd - 12 * DAY, lastMonthEnd - 12 * DAY);
      await t.post(`/leave/requests/${refused}/cancel`, hr, { reason: 'Erreur' });
      expect(await row()).toMatchObject({
        minutes: 0, absences: [{ typeName: 'Congé payé', isPaid: true, days: 2.5 }, { typeName: 'Congé sans solde', isPaid: false, days: 2 }],
      });
      expect((await row(hr.employeeId)).absences).toEqual([]);
    });

    it('un collaborateur parti reste visible, jusqu\'à son départ', async () => {
      await record(lastMonthEnd - 3 * DAY, lastMonthEnd);
      await t.post(`/employees/${kossi.employeeId}/archive`, hr, { leftOn: iso(lastMonthEnd - 2 * DAY) });
      expect((await row()).absences).toEqual([{ typeName: 'Congé payé', isPaid: true, days: 2 }]);
    });

    it('une demande en attente est signalée, sans empêcher la clôture', async () => {
      await t.patch(`/leave/types/${types['Permission']}`, owner, { maxDaysBack: null });
      await t.post('/leave/requests', kossi, { typeId: types['Permission'], start: iso(lastMonthEnd), end: iso(lastMonthEnd) });
      expect(await recap()).toMatchObject({ pendingAbsences: 1, canClose: true, absencesChanged: false });
      expect((await close()).status).toBe(200);
    });

    it('après la clôture : averti avant, signalé ensuite, jamais bloqué', async () => {
      const dates = { typeId: types['Congé payé'], employeeId: kossi.employeeId, start: iso(lastMonthEnd), end: iso(lastMonthEnd) };
      const issues = async () => (await t.post('/leave/requests/preview', hr, dates)).body.issues;
      expect(await issues()).not.toContainEqual({ code: 'month_closed', blocking: false });
      expect((await close()).body.absencesChanged).toBe(false);
      expect(await issues()).toContainEqual({ code: 'month_closed', blocking: false });
      await record(lastMonthEnd, lastMonthEnd);
      expect((await recap()).absencesChanged).toBe(true);
      await t.patch(`/leave/types/${types['Permission']}`, owner, { maxDaysBack: null });
      await t.post('/leave/requests', kossi, { typeId: types['Permission'], start: iso(lastMonthEnd - DAY), end: iso(lastMonthEnd - DAY) });
      expect((await t.get('/leave/requests/review', hr)).body.items[0].advice).toMatchObject({ monthClosed: true });
    });

    it('rien d\'une autre entreprise', async () => {
      await record(lastMonthEnd, lastMonthEnd);
      const other = await recap(await t.registerCompany());
      expect(other.employees.flatMap((e: { absences: object[] }) => e.absences)).toEqual([]);
      expect(other.pendingAbsences).toBe(0);
    });
  });
});
