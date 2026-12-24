import { sql } from 'kysely';
import { RemindersService } from '../src/reminders/reminders.service';
import { reminderEmail } from '../src/reminders/reminder-email';
import { asOwner, createTestApp, Session, TestApp } from './helpers';

const DAY = 86_400_000;
/** Fuseau où il est `hour` h en ce moment : les tests passent à toute heure. */
const zoneAt = (hour: number) => {
  const offset = ((hour - new Date().getUTCHours() + 36) % 24) - 12;
  return `Etc/GMT${offset > 0 ? '-' : '+'}${Math.abs(offset)}`;
};

describe('Rappels d\'abonnement', () => {
  let t: TestApp;
  let owner: Session;
  let email: string;
  let reminders: RemindersService;
  beforeAll(async () => { t = await createTestApp(); reminders = t.app.get(RemindersService); });
  afterAll(async () => { await t.app.close(); });
  beforeEach(async () => {
    await asOwner("update billing.subscription set status = 'canceled'"); // entreprises des autres tests
    owner = await t.registerCompany();
    email = await emailOf(owner);
    await setZone(zoneAt(12));
    t.mailer.fail = false;
    t.mailer.configured = true;
    t.mailer.sent = [];
  });

  const emailOf = async (s: Session): Promise<string> => (await t.get('/me', s)).body.user.email;
  const setZone = (tz: string, s = owner) => asOwner('update platform.company set default_timezone = $2 where id = $1', [s.ctx.companyId, tz]);
  const endsIn = (days: number, s = owner, graceDays = 7) => {
    const end = new Date(Date.now() + days * DAY + 3_600_000);
    return t.setSubscription(s, 'active', null, end, new Date(end.getTime() + graceDays * DAY));
  };
  const trialEndsIn = (days: number) => t.setSubscription(owner, 'trialing', new Date(Date.now() + days * DAY + 3_600_000));
  /** Rapproche l'échéance de `days` jours. */
  const travel = (days: number) => asOwner(`update billing.paid_period set starts_at = starts_at - make_interval(days => $2),
    ends_at = ends_at - make_interval(days => $2), grace_ends_at = grace_ends_at - make_interval(days => $2) where company_id = $1`, [owner.ctx.companyId, days]);
  const travelTrial = async (days: number) => {
    for (const table of ['subscription', 'reminder']) {
      await asOwner(`update billing.${table} set trial_ends_at = trial_ends_at - make_interval(days => $2) where company_id = $1`, [owner.ctx.companyId, days]);
    }
  };
  /** E-mails reçus jour après jour, la tâche tournant deux fois par jour. */
  const daily = async (days: number, next: (d: number) => Promise<unknown>) => {
    const seen: string[][] = [];
    for (let day = 0; day < days; day++) {
      await reminders.run();
      await reminders.run();
      seen.push(received());
      t.mailer.sent = [];
      await next(1);
    }
    return seen;
  };
  const later = () => asOwner("update billing.reminder set next_attempt_at = now() - interval '1 second' where company_id = $1", [owner.ctx.companyId]);
  const received = (to = email) => t.mailer.sent.filter((m) => m.to.email === to).map((m) => m.subject.replace(/^Votre formule .* se termine /, ''));
  const renewalDue = async (s = owner) => (await t.get('/subscription', s)).body.renewalDue;

  it('7 jours avant, 3 jours avant et la veille : trois e-mails, pas un de plus', async () => {
    await endsIn(9);
    expect(await daily(10, travel)).toEqual([[], [], ['dans 7 jours'], [], [], [], ['dans 3 jours'], [], ['demain'], []]);
  });

  it('retard de paiement : un e-mail au début de la grâce, un la veille du blocage, puis plus rien', async () => {
    await endsIn(0);
    await travel(1);
    expect(await daily(9, travel)).toEqual([
      ['Votre formule Basique est à renouveler'], [], [], [], [], ['Votre accès à Jobely sera bloqué demain'], [], [], [],
    ]);
    expect((await t.get('/subscription', owner)).body.state).toBe('expired');
  });

  it('fin d\'essai : 3 jours avant et la veille, puis plus rien', async () => {
    await trialEndsIn(5);
    expect(await daily(8, travelTrial)).toEqual([
      [], [], ['Votre essai Jobely se termine dans 3 jours'], [], ['Votre essai Jobely se termine demain'], [], [], [],
    ]);
  });

  it('essai prolongé : la nouvelle date est rappelée', async () => {
    await trialEndsIn(1);
    await reminders.run();
    await trialEndsIn(3);
    await reminders.run();
    expect(received()).toEqual(['Votre essai Jobely se termine demain', 'Votre essai Jobely se termine dans 3 jours']);
  });

  it('abonné pendant l\'essai, ou grâce déjà réglée : aucun rappel', async () => {
    const settle = async (path: string, body: object = {}) => {
      const { invoice } = (await t.post(path, owner, body)).body;
      await asOwner('select billing.settle_invoice($1, $2, $3)', [invoice.id, Number(invoice.total), invoice.currency]);
      await reminders.run();
      expect(received()).toEqual([]);
    };
    await trialEndsIn(1);
    const { plans } = (await t.get('/subscription/plans', owner)).body;
    await settle('/subscription/change', { planId: plans.find((p: { code: string }) => p.code === 'starter').id, interval: 'month' });
    await travel(33);
    expect((await t.get('/subscription', owner)).body.state).toBe('grace');
    await settle('/subscription/renew');
  });

  it('résilié, la période se termine sans e-mail de retard', async () => {
    await endsIn(0);
    await asOwner('update billing.subscription set cancel_at_period_end = true where company_id = $1', [owner.ctx.companyId]);
    await travel(1);
    await reminders.run();
    expect(received()).toEqual([]);
  });

  it('tâche arrêtée plusieurs jours : le palier manqué est rattrapé, avec le vrai nombre de jours', async () => {
    await endsIn(5);
    await reminders.run();
    expect(received()).toEqual(['dans 5 jours']);
    t.mailer.sent = [];
    await travel(5);
    await reminders.run();
    expect(received()).toEqual(['aujourd\'hui']);
  });

  it('l\'application propose le renouvellement dès le premier rappel, et pendant la grâce', async () => {
    expect(await renewalDue()).toBe(false); // essai
    await endsIn(8);
    expect(await renewalDue()).toBe(false);
    await travel(1);
    expect(await renewalDue()).toBe(true);
    await travel(9);
    expect((await t.get('/subscription', owner)).body).toMatchObject({ state: 'grace', renewalDue: true });
    await travel(7);
    expect((await t.get('/subscription', owner)).body).toMatchObject({ state: 'expired', renewalDue: false });
  });

  it.each([
    ['résiliation demandée', () => asOwner('update billing.subscription set cancel_at_period_end = true where company_id = $1', [owner.ctx.companyId])],
    ['abonnement suspendu', () => asOwner("update billing.subscription set status = 'suspended' where company_id = $1", [owner.ctx.companyId])],
    ['compte désactivé', () => asOwner("update platform.user_account set status = 'disabled' where id = $1", [owner.ctx.userId])],
    ['nuit', () => setZone(zoneAt(3))],
  ])('aucun e-mail : %s', async (_, arrange) => {
    await endsIn(2);
    await arrange();
    await reminders.run();
    expect(received()).toEqual([]);
  });

  it('période suivante réellement payée : plus de rappel ni de bouton', async () => {
    await endsIn(2);
    expect(await renewalDue()).toBe(true);
    const { invoice } = (await t.post('/subscription/renew', owner)).body;
    await asOwner('select billing.settle_invoice($1, $2, $3)', [invoice.id, Number(invoice.total), invoice.currency]);
    expect(await renewalDue()).toBe(false);
    await reminders.run();
    expect(received()).toEqual([]);
  });

  it('écrit seulement à ceux qui gèrent l\'abonnement, chacun pour son entreprise', async () => {
    const finance = await emailOf(await t.addMember(owner, 'finance_manager'));
    const employee = await emailOf(await t.addMember(owner, 'employee'));
    const other = await t.registerCompany();
    await setZone(zoneAt(12), other);
    await endsIn(3);
    await endsIn(20, other);
    await reminders.run();
    expect(received()).toEqual(['dans 3 jours']);
    expect(received(finance)).toEqual(['dans 3 jours']);
    expect(received(employee)).toEqual([]);
    expect(received(await emailOf(other))).toEqual([]);
  });

  it('plusieurs instances en même temps : un seul e-mail', async () => {
    await endsIn(1);
    const runs = await Promise.all(Array.from({ length: 6 }, () => reminders.run()));
    expect(received()).toEqual(['demain']);
    expect(runs.reduce((n, r) => n + r.sent, 0)).toBe(1);
  });

  it('plus de rappels qu\'un lot n\'en contient : tous partent', async () => {
    await endsIn(1);
    await asOwner(`with u as (insert into platform.user_account (email, password_hash, status)
        select 'lot' || i || '-' || gen_random_uuid() || '@demo.test', 'x', 'active' from generate_series(1, 44) i returning id),
      m as (insert into platform.membership (company_id, user_id, status, activated_at) select $1, id, 'active', now() from u returning id)
      insert into iam.role_assignment (company_id, membership_id, role_id, scope_type)
      select $1, m.id, r.id, 'company' from m, iam.role r where r.is_system and r.code = 'finance_manager'`, [owner.ctx.companyId]);
    expect(await reminders.run()).toEqual({ sent: 45, failed: 0 });
    expect(new Set(t.mailer.sent.map((m) => m.to.email)).size).toBe(45);
  });

  it('panne de Brevo : nouvel essai après un délai, cinq au plus, puis le palier suivant repart', async () => {
    await endsIn(3);
    t.mailer.fail = true;
    expect(await reminders.run()).toEqual({ sent: 0, failed: 1 });
    expect(await reminders.run()).toEqual({ sent: 0, failed: 0 }); // délai en cours
    for (let i = 0; i < 4; i++) { await later(); expect((await reminders.run()).failed).toBe(1); }
    await later();
    t.mailer.fail = false;
    expect(await reminders.run()).toEqual({ sent: 0, failed: 0 }); // cinq essais faits
    await travel(2);
    await reminders.run();
    expect(received()).toEqual(['demain']);
  });

  it('panne puis rétablissement : le rappel part une seule fois', async () => {
    await endsIn(3);
    t.mailer.fail = true;
    await reminders.run();
    t.mailer.fail = false;
    await later();
    await reminders.run();
    await later();
    await reminders.run();
    expect(received()).toEqual(['dans 3 jours']);
  });

  it('Brevo non configuré : rien n\'est réservé, le rappel partira une fois la clé en place', async () => {
    await endsIn(3);
    t.mailer.configured = false;
    expect(await reminders.run()).toEqual({ sent: 0, failed: 0 });
    t.mailer.configured = true;
    await reminders.run();
    expect(received()).toEqual(['dans 3 jours']);
  });

  it('fuseau inconnu de PostgreSQL : repli sur UTC, ni l\'écran ni les autres rappels ne sont bloqués', async () => {
    await setZone('Fuseau/Inconnu');
    await endsIn(3);
    expect(await renewalDue()).toBe(true);
    await expect(reminders.run()).resolves.toMatchObject({ failed: 0 });
  });

  it.each([
    ['select * from billing.claim_reminders(10)'], ["select billing.mark_reminder_sent('00000000-0000-4000-8000-000000000000')"],
    ['select 1 from billing.reminder'],
  ])('hors de la tâche, la base refuse : %s', async (query) => {
    await expect(t.db.withContext(owner.ctx, (trx) => sql.raw(query).execute(trx))).rejects.toMatchObject({ code: '42501' });
    await expect(t.db.withAdmin((trx) => sql.raw(query).execute(trx))).rejects.toMatchObject({ code: '42501' });
    await expect(t.db.withBilling((trx) => sql.raw(query).execute(trx))).rejects.toMatchObject({ code: '42501' });
  });

  it.each([
    ['select email from platform.user_account'], ['select 1 from billing.subscription'], ['select 1 from hr.employee'],
    ["select billing.settle_invoice('00000000-0000-4000-8000-000000000000', 0, 'XOF')"],
  ])('le rôle de la tâche n\'accède à rien d\'autre : %s', async (query) => {
    await expect(t.db.withScheduler((trx) => sql.raw(query).execute(trx))).rejects.toMatchObject({ code: '42501' });
  });

  it('contenu : noms échappés, dates du fuseau, aucun lien ni montant', () => {
    const base = {
      kind: 'renewal' as const, firstName: '<b>Afi</b>', companyName: 'Atelier <i>\nSARL', planName: 'Startup', timezone: 'Asia/Tokyo', daysLeft: 1,
      endsAt: new Date('2027-01-01T20:00:00Z'), graceEndsAt: new Date('2027-01-08T20:00:00Z'),
    };
    const m = reminderEmail(base);
    expect(m.subject).toBe('Votre formule Startup se termine demain');
    expect(m.html).toContain('&lt;b&gt;Afi&lt;/b&gt;');
    expect(m.html).not.toMatch(/<b>|<i>|href|https?:/);
    for (const body of [m.html, m.text]) {
      expect(body).toContain('2 janvier 2027');
      expect(body).toContain('9 janvier 2027');
      expect(body).not.toMatch(/€|FCFA|XOF/);
    }
    const { graceEndsAt: _, planName: __, ...trial } = base;
    const others = [reminderEmail({ ...base, kind: 'grace' }), reminderEmail({ ...trial, kind: 'trial' })];
    for (const o of others) expect(o.html).not.toMatch(/<b>|<i>|href|https?:|undefined|€|XOF/);
    expect(others[0].text).toContain('reste ouvert jusqu\'au 9 janvier 2027');
    expect(others[1].text).toContain('se termine le 2 janvier 2027');
    expect(reminderEmail({ ...base, firstName: null, graceEndsAt: base.endsAt }).text).toMatch(/^Bonjour,\n[\s\S]*bloqué à cette date/);
  });
});
