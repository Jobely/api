import { TeamRemindersService } from '../src/notifications/team-reminders.service';
import { asOwner, createTestApp, Session, TestApp } from './helpers';

type Member = Session & { employeeId: string };
interface Item { id: string; kind: string; read: boolean; count: number; person: object | null; data: Record<string, string> }

const DAY = 86_400_000;
const iso = (d: number) => new Date(d).toISOString().slice(0, 10);
const hour = new Date().getUTCHours();
/** Fuseau où il est actuellement cette heure-là. */
const zoneAt = (local: number) => { const o = local - hour; return o === 0 ? 'Etc/GMT' : `Etc/GMT${o > 0 ? '-' : '+'}${Math.abs(o)}`; };
/** Aujourd'hui à midi dans l'entreprise. */
const today = Date.parse(iso(Date.now() + (12 - hour) * 3_600_000));
const ago = (n: number) => iso(today - n * DAY);
const monday = today - ((new Date(today).getUTCDay() + 6) % 7) * DAY;
const month = iso(Date.UTC(new Date(today).getUTCFullYear(), new Date(today).getUTCMonth() - 1, 1)).slice(0, 7);
const OFF = { hours: 'off', reviewAfterDays: null, closeDay: null, sendHour: 9, excluded: [] as string[] };

describe('Notifications, lot 3 : rappels de l\'entreprise (e2e)', () => {
  let t: TestApp;
  let owner: Session;
  let kossi: Member;
  beforeAll(async () => { t = await createTestApp(); });
  beforeEach(async () => {
    owner = await company();
    kossi = await member(owner, 'employee');
  });
  afterAll(async () => { await t.app.close(); });

  /** Midi, sept jours ouvrés sur sept et sans jour férié : le résultat ne dépend pas de la date du test. */
  const company = async () => {
    const o = await t.registerCompany();
    const id = o.ctx.companyId;
    await asOwner('update platform.company set default_timezone = $2 where id = $1', [id, zoneAt(12)]);
    await asOwner('delete from absence.holiday where company_id = $1', [id]);
    await asOwner("update absence.leave_policy set working_days = '{1,2,3,4,5,6,7}' where company_id = $1", [id]);
    return o;
  };
  const longAgo = (s: Session) => asOwner("update platform.membership set activated_at = now() - interval '90 days' where id = $1", [s.ctx.membershipId]);
  const member = async (o: Session, role: string): Promise<Member> => {
    const m = await t.addMember(o, role);
    await longAgo(m);
    return m;
  };
  const put = (s: Session, body: object) => t.http.put('/notifications/reminders').set('Authorization', `Bearer ${s.token}`).send(body);
  /** Règle les rappels comme s'ils l'étaient depuis longtemps. */
  const set = async (body: object, o = owner) => {
    expect((await put(o, { ...OFF, ...body })).status).toBe(200);
    await due(o);
  };
  const due = (o = owner) => asOwner('update platform.reminder_setting set last_run_on = null, hours_reminded_on = null where company_id = $1', [o.ctx.companyId]);
  const run = () => t.app.get(TeamRemindersService).run();
  const inbox = async (s: Session): Promise<Item[]> => (await t.get('/notifications?limit=100', s)).body.items;
  const reminders = async (s: Session) => (await inbox(s)).filter((n) => n.kind.startsWith('reminder.'));
  const holiday = (date: string) => asOwner(`insert into absence.holiday (company_id, calendar_id, holiday_on, name)
    select company_id, id, $2, 'Fête' from absence.holiday_calendar where company_id = $1`, [owner.ctx.companyId, date]);
  const declare = async (s: Session, date: string, body: object = {}) => {
    const r = await t.post('/time-entries', s, { date, start: '08:00', end: '12:00', breakMinutes: 0, ...body });
    expect([r.status, r.body.code]).toEqual([201, undefined]);
    return r.body as { id: string; version: number };
  };
  const ask = async (s: Session, date: string, body: object = {}) => {
    const typeId = (await t.get('/leave/types', kossi)).body.items.find((x: { name: string }) => x.name === 'Congé payé').id;
    const r = await t.post('/leave/requests', s, { typeId, start: date, end: date, ...body });
    expect([r.status, r.body.code]).toEqual([201, undefined]);
    return r.body.id as string;
  };
  /** En attente depuis ce nombre de jours. */
  const age = async (days: number) => {
    const values = [owner.ctx.companyId, days];
    await asOwner('alter table worktime.time_entry disable trigger user');
    await asOwner('update worktime.time_entry set updated_at = now() - make_interval(days => $2) where company_id = $1', values);
    await asOwner('alter table worktime.time_entry enable trigger user');
    await asOwner('update absence.leave_request set submitted_at = now() - make_interval(days => $2) where company_id = $1', values);
  };

  describe('réglages', () => {
    it('rien au départ ; le propriétaire et les RH les choisissent ; tracé', async () => {
      expect((await t.get('/notifications/reminders', owner)).body).toEqual(OFF);
      await run();
      expect(await reminders(kossi)).toEqual([]);
      const hr = await member(owner, 'hr_manager');
      const wanted = { hours: 'weekly', reviewAfterDays: 3, closeDay: 5, sendHour: 17, excluded: [kossi.employeeId] };
      const saved = { ...wanted, excluded: [{ id: kossi.employeeId, firstName: 'Kossi', lastName: 'Mensah' }] };
      const r = await put(hr, wanted);
      expect([r.status, r.body]).toEqual([200, saved]);
      expect((await t.get('/notifications/reminders', owner)).body).toEqual(saved);
      expect(await asOwner("select details from audit.audit_log where company_id = $1 and action = 'reminders.update'", [owner.ctx.companyId]))
        .toEqual([{ details: { ...wanted, excluded: 1 } }]);
    });

    it('ni les collaborateurs, ni les responsables d\'équipe, de paie ou de finance', async () => {
      for (const role of ['employee', 'team_leader', 'payroll_manager', 'finance_manager']) {
        const m = await t.addMember(owner, role);
        expect((await t.get('/notifications/reminders', m)).status).toBe(403);
        expect((await put(m, OFF)).status).toBe(403);
      }
      const dept = await t.addDepartment(owner, 'Atelier');
      const local = await t.addMember(owner, 'hr_manager', { type: 'department', id: dept });
      expect((await put(local, OFF)).status).toBe(403); // droit limité à un département
      expect((await t.get('/notifications/reminders', owner)).body).toEqual(OFF);
    });

    it.each([
      { hours: 'hourly' }, { reviewAfterDays: 0 }, { reviewAfterDays: 31 }, { reviewAfterDays: 1.5 }, { closeDay: 29 }, { sendHour: 6 }, { sendHour: 20 },
      { sendHour: null }, { excluded: ['x'] }, { excluded: null }, { companyId: '00000000-0000-0000-0000-000000000000' }, { reviewAfterDays: undefined },
    ])('valeur refusée : %j', async (bad) => {
      expect((await put(owner, { ...OFF, ...bad })).status).toBe(400);
    });

    it('chaque entreprise a les siens ; pas de personne d\'une autre entreprise', async () => {
      const other = await company();
      const stranger = await member(other, 'employee');
      expect((await put(owner, { ...OFF, excluded: [stranger.employeeId] })).status).toBe(400);
      await set({ hours: 'daily' });
      expect((await t.get('/notifications/reminders', other)).body).toEqual(OFF);
      await run();
      expect(await reminders(kossi)).toHaveLength(1);
      expect(await reminders(stranger)).toEqual([]);
    });
  });

  describe('heures non déclarées', () => {
    it('chaque jour : seulement ceux à qui il manque la veille', async () => {
      const done = await member(owner, 'employee');
      const away = await member(owner, 'employee');
      const asking = await member(owner, 'employee');
      const excluded = await member(owner, 'employee');
      const newcomer = await t.addMember(owner, 'employee'); // arrivé aujourd'hui
      await declare(done, ago(1));
      const id = await ask(away, iso(today + 20 * DAY));
      expect((await t.post(`/leave/requests/${id}/approve`, owner, {})).status).toBe(200);
      await ask(asking, iso(today + 20 * DAY));
      await asOwner('update absence.leave_request set starts_on = $2, ends_on = $3 where company_id = $1', [owner.ctx.companyId, ago(1), ago(0)]); // demandé à temps
      await set({ hours: 'daily', excluded: [excluded.employeeId] });
      await run();
      expect(await reminders(kossi)).toMatchObject([{ kind: 'reminder.hours_missing', read: false, count: 1, person: null, data: { date: ago(1) } }]);
      for (const s of [done, away, asking, excluded, newcomer, owner]) expect(await reminders(s)).toEqual([]);
    });

    it('une déclaration annulée est une réponse ; déclarer, même par un autre, solde le rappel', async () => {
      const cancelled = await member(owner, 'employee');
      const e = await declare(cancelled, ago(1));
      expect((await t.post(`/time-entries/${e.id}/cancel`, cancelled, { version: e.version, reason: 'Pas travaillé' })).status).toBe(200);
      await set({ hours: 'daily' });
      await run();
      expect(await reminders(cancelled)).toEqual([]);
      await declare(kossi, ago(2));
      expect((await reminders(kossi))[0].read).toBe(false); // un autre jour
      await declare(owner, ago(1), { employeeId: kossi.employeeId, reason: 'Par téléphone' });
      expect((await reminders(kossi))[0].read).toBe(true);
    });

    it('le jour ouvré précédent : ni week-end, ni jour férié', async () => {
      const weekday = new Date(today - DAY).getUTCDay() || 7;
      const open = [1, 2, 3, 4, 5, 6, 7].filter((d) => d !== weekday);
      await asOwner('update absence.leave_policy set working_days = $2 where company_id = $1', [owner.ctx.companyId, open]);
      await holiday(ago(2));
      await set({ hours: 'daily' });
      await run();
      expect(await reminders(kossi)).toMatchObject([{ data: { date: ago(3) } }]);
    });

    it('chaque semaine : les jours manquants de la semaine passée, une seule fois', async () => {
      const week = (n: number) => iso(monday - (7 - n) * DAY);
      await declare(kossi, week(0));
      await declare(kossi, week(3));
      await set({ hours: 'weekly' });
      await run();
      expect(await reminders(kossi)).toMatchObject([{ count: 5, data: { start: week(1), end: week(6) } }]);
      await asOwner('update platform.reminder_setting set last_run_on = null where company_id = $1', [owner.ctx.companyId]); // le lendemain
      await run();
      expect(await reminders(kossi)).toHaveLength(1);
    });

    it('jamais pour un mois clôturé ni après un départ', async () => {
      const gone = await member(owner, 'employee');
      await asOwner("update platform.membership set status = 'left' where id = $1", [gone.ctx.membershipId]);
      await asOwner("insert into worktime.time_period (company_id, period, status, closed_at) values ($1, daterange($2::date, $2::date + 1), 'closed', now())",
        [owner.ctx.companyId, ago(1)]);
      await set({ hours: 'daily' });
      await run();
      expect(await asOwner("select 1 from platform.notification where company_id = $1 and kind like 'reminder.%'", [owner.ctx.companyId])).toEqual([]);
    });
  });

  describe('demandes en attente', () => {
    it('le responsable direct, après le délai choisi, puis au plus une fois par délai', async () => {
      const boss = await member(owner, 'employee');
      const hr = await member(owner, 'hr_manager');
      const named = await t.http.put(`/employees/${kossi.employeeId}/manager`).set('Authorization', `Bearer ${owner.token}`).send({ managerId: boss.employeeId });
      expect(named.status).toBe(200);
      const a = await declare(kossi, ago(1));
      await declare(kossi, ago(2));
      const leave = await ask(kossi, iso(today + 40 * DAY));
      await age(1);
      await set({ reviewAfterDays: 2 });
      await run();
      expect(await reminders(boss)).toEqual([]);
      await age(2);
      await due();
      await run();
      const mine = await reminders(boss);
      expect(mine).toHaveLength(2);
      expect(mine.map((n) => [n.kind, n.count, n.read, n.person, n.data])).toEqual(expect.arrayContaining([
        ['reminder.hours_to_review', 2, false, null, {}], ['reminder.leave_to_review', 1, false, null, {}]]));
      for (const s of [hr, owner, kossi]) expect(await reminders(s)).toEqual([]);

      await due(); // le lendemain : trop tôt
      await run();
      expect(await reminders(boss)).toHaveLength(2);
      await asOwner("update platform.notification set created_at = created_at - interval '2 days' where membership_id = $1", [boss.ctx.membershipId]);
      await due();
      await run();
      expect(await reminders(boss)).toHaveLength(4);
      expect((await reminders(boss)).filter((n) => !n.read)).toHaveLength(2); // le nouveau remplace l'ancien

      expect((await t.post(`/time-entries/${a.id}/confirm`, boss, { version: a.version })).status).toBe(200);
      expect((await t.post(`/leave/requests/${leave}/approve`, boss, {})).status).toBe(200);
      expect((await reminders(boss)).filter((n) => !n.read)).toEqual([]); // il s'en occupe
    });

    it('petite équipe : le propriétaire, même pour les heures qu\'il a saisies ; sinon jamais l\'auteur', async () => {
      await declare(owner, ago(1), { employeeId: kossi.employeeId, reason: 'Oubli' });
      await age(1);
      await set({ reviewAfterDays: 1 });
      await run();
      expect(await reminders(owner)).toMatchObject([{ kind: 'reminder.hours_to_review', count: 1 }]);

      const hr = await member(owner, 'hr_manager');
      await declare(hr, ago(2), { employeeId: kossi.employeeId, reason: 'Oubli' });
      await asOwner('delete from platform.notification where company_id = $1', [owner.ctx.companyId]);
      await age(1);
      await due();
      await run();
      expect(await reminders(owner)).toMatchObject([{ count: 1 }]); // celle des RH
      expect(await reminders(hr)).toMatchObject([{ count: 1 }]); // celle du propriétaire
    });

    it('rien si tout est traité', async () => {
      const e = await declare(kossi, ago(1));
      expect((await t.post(`/time-entries/${e.id}/confirm`, owner, { version: e.version })).status).toBe(200);
      await age(10);
      await set({ reviewAfterDays: 1 });
      await run();
      expect(await reminders(owner)).toEqual([]);
    });
  });

  describe('mois à clôturer', () => {
    it('le propriétaire et les RH, une fois par mois ; la clôture le solde pour tous', async () => {
      const hr = await member(owner, 'hr_manager');
      await set({ closeDay: 1 });
      await run();
      expect(await reminders(owner)).toEqual([]); // aucune heure ce mois-là : rien à clôturer
      const e = await declare(hr, `${month}-10`, { employeeId: kossi.employeeId, reason: 'Oubli' });
      await due();
      await run();
      for (const s of [owner, hr]) expect(await reminders(s)).toMatchObject([{ kind: 'reminder.month_to_close', read: false, data: { month } }]);
      expect(await reminders(kossi)).toEqual([]);
      await due();
      await run();
      expect(await reminders(hr)).toHaveLength(1);
      expect((await t.post(`/time-entries/${e.id}/confirm`, owner, { version: e.version })).status).toBe(200);
      expect((await t.post(`/time-periods/${month}/close`, owner)).status).toBe(200);
      expect((await reminders(hr))[0].read).toBe(true);
    });

    it('pas avant le jour choisi, ni une fois clôturé', async () => {
      const e = await declare(owner, `${month}-10`, { employeeId: kossi.employeeId, reason: 'Oubli' });
      const day = new Date(today).getUTCDate();
      if (day < 28) {
        await set({ closeDay: day + 1 });
        await run();
        expect(await reminders(owner)).toEqual([]);
      }
      expect((await t.post(`/time-entries/${e.id}/confirm`, owner, { version: e.version })).status).toBe(200);
      expect((await t.post(`/time-periods/${month}/close`, owner)).status).toBe(200);
      await set({ closeDay: 1 });
      await run();
      expect(await reminders(owner)).toEqual([]);
    });
  });

  describe('quand', () => {
    const count = async () => (await reminders(kossi)).length;
    const zone = (z: string) => asOwner('update platform.company set default_timezone = $2 where id = $1', [owner.ctx.companyId, z]);

    it('rien ne part au moment où l\'on enregistre, ni avant l\'heure choisie', async () => {
      expect((await put(owner, { ...OFF, hours: 'daily' })).status).toBe(200); // il est midi, l'envoi est à 9 h
      await run();
      expect(await count()).toBe(0);
      await set({ hours: 'daily', sendHour: 13 });
      await run();
      expect(await count()).toBe(0);
      expect((await put(owner, { ...OFF, hours: 'daily', sendHour: 12 })).status).toBe(200);
      await run();
      expect(await count()).toBe(0);
      await due();
      await run();
      expect(await count()).toBe(1);
    });

    it('une seule fois par jour, même à plusieurs instances et après un nouveau réglage', async () => {
      await set({ hours: 'daily' });
      await Promise.all([run(), run(), run()]);
      await run();
      expect((await put(owner, { ...OFF, hours: 'daily', sendHour: 13 })).status).toBe(200);
      await asOwner('update platform.reminder_setting set send_hour = 12 where company_id = $1', [owner.ctx.companyId]); // l'heure arrive
      await run();
      expect(await count()).toBe(1);
    });

    it('ni la nuit, ni un jour non travaillé', async () => {
      await set({ hours: 'daily' });
      await zone(zoneAt(22 - hour <= 14 ? 22 : 2));
      await run();
      expect(await count()).toBe(0);
      await zone(zoneAt(12));
      await holiday(ago(0));
      await run();
      expect(await count()).toBe(0);
    });

    it('jamais pour une entreprise sans abonnement actif', async () => {
      await set({ hours: 'daily' });
      await t.setSubscription(owner, 'trialing', new Date(Date.now() - DAY));
      await run();
      expect(await asOwner("select 1 from platform.notification where company_id = $1 and kind like 'reminder.%'", [owner.ctx.companyId])).toEqual([]);
    });

    it('l\'échec d\'une entreprise n\'empêche pas les autres', async () => {
      const other = await company();
      const second = await member(other, 'employee');
      await set({ hours: 'daily' });
      await set({ hours: 'daily' }, other);
      await asOwner("create function public.panne() returns trigger language plpgsql as 'begin if new.company_id::text = tg_argv[0] then raise exception ''panne''; end if; return new; end'");
      await asOwner(`create trigger panne before insert on platform.notification for each row execute function public.panne('${owner.ctx.companyId}')`);
      try { await run(); } finally {
        await asOwner('drop trigger panne on platform.notification');
        await asOwner('drop function public.panne()');
      }
      expect(await count()).toBe(0);
      expect(await reminders(second)).toHaveLength(1);
    });
  });
});
