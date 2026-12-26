import { asOwner, createTestApp, Session, TestApp } from './helpers';

const DAY = 86_400_000;
const iso = (d: number) => new Date(d).toISOString().slice(0, 10);
const today = Date.parse(iso(Date.now()));
type Member = Session & { employeeId: string };
type Named = { id: string; name: string };

const FR = ['Congé payé', 'Permission', 'Maladie', 'Événement familial', 'Congé sans solde', 'Maternité', 'Paternité'];
const EN = ['Paid leave', 'Short leave', 'Sick leave', 'Family event', 'Unpaid leave', 'Maternity leave', 'Paternity leave'];
const CUSTOM = {
  isPaid: true, requiresBalance: false, needsApproval: true, overdraw: 'warn', daysPerMonth: null, maxDaysBack: 0, isConfidential: false,
};

describe('Textes de départ dans la langue du lecteur', () => {
  let t: TestApp;
  let owner: Session;
  let kossi: Member;
  beforeAll(async () => { t = await createTestApp(); });
  beforeEach(async () => {
    owner = await t.registerCompany();
    kossi = await t.addMember(owner, 'employee');
  });
  afterAll(async () => { await t.app.close(); });

  const read = async (path: string, s: Session, lang?: string) => {
    const r = await (lang ? t.get(path, s).set('Accept-Language', lang) : t.get(path, s));
    expect(r.status).toBe(200);
    return r.body;
  };
  const code = (r: { status: number; body: { code?: string } }) => [r.status, r.body.code];
  const types = async (lang?: string): Promise<Named[]> => (await read('/leave/types', kossi, lang)).items;
  const names = async (lang?: string) => (await types(lang)).map((x) => x.name);
  const activities = async (lang?: string): Promise<Named[]> => (await read('/work-categories', kossi, lang)).items;

  it('français par défaut, anglais si le téléphone est en anglais', async () => {
    for (const lang of [undefined, 'fr', 'fr-FR,en;q=0.8', 'de', 'entre,en']) expect(await names(lang)).toEqual(FR);
    for (const lang of ['en', 'en-GB', 'EN-us,fr;q=0.5']) expect(await names(lang)).toEqual(EN);
    expect((await activities()).map((c) => c.name)).toEqual(['Général']);
    expect((await activities('en')).map((c) => c.name)).toEqual(['General']);
  });

  it('un nom saisi ou modifié par l\'entreprise reste tel quel dans toutes les langues', async () => {
    const [paid] = await types();
    await t.patch(`/leave/types/${paid.id}`, owner, { name: 'Vacances annuelles' });
    await t.post('/leave/types', owner, { ...CUSTOM, name: 'Pèlerinage' });
    await t.patch(`/work-categories/${(await activities())[0].id}`, owner, { name: 'Bureau' });
    await t.post('/work-categories', owner, { name: 'Livraison' });
    expect(new Set(await names('en'))).toEqual(new Set(['Vacances annuelles', 'Pèlerinage', ...EN.slice(1)]));
    expect(new Set(await names('fr'))).toEqual(new Set(['Vacances annuelles', 'Pèlerinage', ...FR.slice(1)]));
    expect((await activities('en')).map((c) => c.name)).toEqual(['Bureau', 'Livraison']);
  });

  it('modifier un autre réglage en anglais ne fige pas la traduction', async () => {
    const [paid] = await types();
    const r = await t.patch(`/leave/types/${paid.id}`, owner, { maxDaysBack: 5 }).set('Accept-Language', 'en');
    expect(r.body.types[0].name).toBe('Paid leave');
    expect((await names())[0]).toBe('Congé payé');
  });

  it('remettre le nom de départ en anglais : chacun le retrouve dans sa langue', async () => {
    const [paid] = await types();
    await t.patch(`/leave/types/${paid.id}`, owner, { name: 'Vacances' });
    expect((await t.patch(`/leave/types/${paid.id}`, owner, { name: 'paid leave' })).status).toBe(200);
    expect(await names()).toEqual(FR);
    expect(await names('en')).toEqual(EN);
  });

  it('jamais deux fois le même nom affiché, quelle que soit la langue', async () => {
    for (const name of ['Sick leave', 'sick LEAVE', 'maladie']) {
      expect(code(await t.post('/leave/types', owner, { ...CUSTOM, name }))).toEqual([409, 'leave_type_name_taken']);
    }
    expect(code(await t.post('/work-categories', owner, { name: 'General' }))).toEqual([409, 'work_category_name_taken']);
    const own = (await t.post('/work-categories', owner, { name: 'Vente' })).body.items.find((c: Named) => c.name === 'Vente');
    expect(code(await t.patch(`/work-categories/${own.id}`, owner, { name: 'general' }))).toEqual([409, 'work_category_name_taken']);

    // Le nom se libère avec l'élément de départ, qui ne peut plus revenir tant qu'il est pris.
    const general = (await activities())[0].id;
    await t.patch(`/work-categories/${general}`, owner, { isActive: false });
    expect((await t.patch(`/work-categories/${own.id}`, owner, { name: 'General' })).status).toBe(200);
    expect(code(await t.patch(`/work-categories/${general}`, owner, { isActive: true }))).toEqual([409, 'work_category_name_taken']);
    expect((await activities('fr')).map((c) => c.name)).toEqual(['General']); // saisi par l'entreprise
    // Une autre entreprise n'est pas concernée.
    expect((await t.post('/work-categories', await t.registerCompany(), { name: 'Vente' })).status).toBe(201);
  });

  it('heures : traduites à la lecture, et l\'historique garde le nom choisi alors', async () => {
    const declared = await t.declareHours(kossi, { date: iso(today - DAY), start: '08:00', end: '12:00' });
    expect(declared.status).toBe(201);
    const shown = async (lang?: string) => (await read(`/time-entries/${declared.body.id}`, kossi, lang)).categories[0].name;
    expect([await shown(), await shown('en')]).toEqual(['Général', 'General']);
    await t.patch(`/work-categories/${(await activities())[0].id}`, owner, { name: 'Bureau' });
    expect([await shown(), await shown('en')]).toEqual(['Général', 'General']);
    const stored = await asOwner<{ names: string[] }>(
      'select category_names as names from worktime.time_entry_version where time_entry_id = $1', [declared.body.id]);
    expect(stored).toEqual([{ names: ['Général'] }]);
  });

  it('absences : demande, soldes, départ, fin d\'année et récapitulatif du mois', async () => {
    const [paid, permission] = await types();
    await t.patch(`/leave/types/${paid.id}`, owner, { daysPerMonth: null });
    await t.http.put('/leave/settings').set('Authorization', `Bearer ${owner.token}`).send({ workingDays: [1, 2, 3, 4, 5, 6, 7] });
    await t.post('/leave/balances/adjust', owner, { employeeId: kossi.employeeId, typeId: paid.id, days: 10, reason: 'Départ' });
    const request = async (typeId: string, day: number, comment: string) => {
      const r = await t.post('/leave/requests', owner, { typeId, employeeId: kossi.employeeId, start: iso(day), end: iso(day), comment });
      expect(r.status).toBe(201);
      return r.body.id as string;
    };
    await request(permission.id, today, 'Départ');
    const later = await request(paid.id, today + 10 * DAY, 'Départ');

    const q = `employeeId=${kossi.employeeId}`;
    const [departure, months, ends] = await Promise.all([
      read(`/employees/${kossi.employeeId}/departure`, owner, 'en'), read(`/time-periods/${iso(today).slice(0, 7)}`, owner, 'en'),
      read(`/leave/year-end/${new Date(today).getUTCFullYear() - 1}`, owner, 'en')]);
    expect(departure.balances[0].name).toBe('Paid leave');
    expect(ends.types[0].name).toBe('Paid leave');
    expect(JSON.stringify(months)).toContain('"typeName":"Short leave"');
    expect((await read(`/leave/absences?from=${iso(today)}&to=${iso(today)}`, owner, 'en')).items[0].typeName).toBe('Short leave');

    expect((await t.post(`/employees/${kossi.employeeId}/archive`, owner)).status).toBe(200);
    const account = await read(`/leave/balances?${q}`, owner, 'en');
    expect(account.balances[0].name).toBe('Paid leave');
    const reasons = (b: { movements: { type: string; reason: string | null }[] }, type: string) => b.movements.filter((x) => x.type === type).map((x) => x.reason);
    expect(reasons(account, 'reversal')).toEqual(['Departure']);
    expect(reasons(account, 'adjustment')).toEqual(['Départ']); // saisi par le propriétaire
    expect(reasons(await read(`/leave/balances?${q}`, owner), 'reversal')).toEqual(['Départ']);

    const detail = await read(`/leave/requests/${later}`, owner, 'en');
    expect(detail).toMatchObject({ typeName: 'Paid leave', comment: 'Départ' });
    expect(detail.history.at(-1)).toMatchObject({ type: 'canceled', comment: 'Departure' });
    expect((await read(`/leave/requests/${later}`, owner)).history.at(-1).comment).toBe('Départ');
  });

  it('formules et factures ; une formule renommée par Jobely garde son nom', async () => {
    const plans = async (lang?: string): Promise<{ id: string; code: string; name: string }[]> => (await read('/subscription/plans', owner, lang)).plans;
    const standard = async (lang?: string) => (await plans(lang)).filter((p) => ['starter', 'business', 'professional', 'enterprise'].includes(p.code)).map((p) => p.name);
    expect(await standard()).toEqual(['Basique', 'Startup', 'Max', 'Sur mesure']);
    expect(await standard('en')).toEqual(['Basic', 'Startup', 'Max', 'Custom']);
    expect((await read('/subscription', owner, 'en')).plan.name).toBe('Basic');

    const starter = (await plans()).find((p) => p.code === 'starter')!;
    const order = await t.post('/subscription/change', owner, { planId: starter.id, interval: 'month' });
    expect([order.status, order.body.invoice?.plan]).toEqual([200, 'Basique']);
    expect((await read('/subscription/invoices', owner, 'en')).items[0].plan).toBe('Basic');

    await asOwner(`update billing.plan set name = 'Essentiel' where code = 'starter'`);
    try {
      expect((await standard('en'))[0]).toBe('Essentiel');
      expect((await read('/subscription/invoices', owner, 'en')).items[0].plan).toBe('Basic'); // nom de l'époque
    } finally {
      await asOwner(`update billing.plan set name = 'Basique' where code = 'starter'`);
    }
  });

  it('la langue ne reste pas d\'une requête à l\'autre', async () => {
    const all = await Promise.all(Array.from({ length: 30 }, (_, i) => names(i % 2 ? 'en' : 'fr')));
    all.forEach((list, i) => expect(list).toEqual(i % 2 ? EN : FR));
  });
});
