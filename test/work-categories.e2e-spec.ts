import { randomUUID } from 'crypto';
import { sql } from 'kysely';
import { asOwner, createTestApp, Session, TestApp } from './helpers';

const day = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);
type Member = Session & { employeeId: string };
interface Category { id: string; name: string; isActive: boolean }

describe('Catégories de travail', () => {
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
  const offered = async (s: Session): Promise<Category[]> => (await t.get('/work-categories', s)).body.items;
  const names = async (s: Session) => (await offered(s)).map((c) => c.name);
  const create = async (name: string, s: Session = owner): Promise<Category> => {
    const r = await t.post('/work-categories', s, { name });
    expect(r.status).toBe(201);
    return r.body.items.find((c: Category) => c.name === name.trim());
  };
  const hours = { date: day(1), start: '08:00', end: '12:00' };
  const declare = (s: Session, body: object) => t.post('/time-entries', s, { ...hours, ...body });
  const refused = { code: 'validation_error', fields: [{ field: 'categoryIds', rules: ['categoryNotOffered'] }] };

  it('exige un jeton', async () => {
    expect((await t.http.get('/work-categories')).status).toBe(401);
    expect((await t.http.post('/work-categories').send({ name: 'X' })).status).toBe(401);
  });

  it('une nouvelle entreprise ne propose que « Général »', async () => {
    const r = await t.get('/work-categories', kossi);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ items: [{ id: expect.any(String), name: 'Général', isActive: true }] });
  });

  it('le propriétaire et les RH créent, renomment, désactivent et réactivent', async () => {
    const delivery = await create(' Livraison ', hr);
    await create('Vente');
    expect(await names(kossi)).toEqual(['Général', 'Livraison', 'Vente']);

    expect((await t.patch(`/work-categories/${delivery.id}`, owner, { name: 'Transport' })).status).toBe(200);
    expect((await t.patch(`/work-categories/${(await offered(kossi))[0].id}`, hr, { isActive: false })).status).toBe(200);
    expect(await names(kossi)).toEqual(['Transport', 'Vente']);
    const all = await t.get('/work-categories/all', hr);
    expect(all.body.items.map((c: Category) => [c.name, c.isActive])).toEqual([['Transport', true], ['Vente', true], ['Général', false]]);
    expect((await t.patch(`/work-categories/${all.body.items[2].id}`, hr, { isActive: true })).status).toBe(200);
    expect(await names(kossi)).toEqual(['Général', 'Transport', 'Vente']);

    const audit = await asOwner<{ action: string; details: object | null }>(
      `select action, details from audit.audit_log where company_id = $1 and action like 'work_category.%' order by id`, [owner.ctx.companyId]);
    expect(audit.map((a) => a.action)).toEqual([
      'work_category.create', 'work_category.create', 'work_category.update', 'work_category.update', 'work_category.update']);
    const journal = await t.get('/audit?category=hours', owner);
    expect(journal.body.items[0]).toMatchObject({ action: 'work_category.update', category: 'hours' });
  });

  it('refuse un nom vide, trop long ou déjà pris', async () => {
    for (const name of ['  ', 'x'.repeat(61), null, 3]) {
      expect(code(await t.post('/work-categories', owner, { name }))).toEqual([400, 'validation_error']);
    }
    expect(code(await t.post('/work-categories', owner, { name: 'général' }))).toEqual([409, 'work_category_name_taken']);
    const sale = await create('Vente');
    expect(code(await t.patch(`/work-categories/${sale.id}`, owner, { name: 'GÉNÉRAL' }))).toEqual([409, 'work_category_name_taken']);
    expect(code(await t.patch(`/work-categories/${sale.id}`, owner, { name: null }))).toEqual([400, 'validation_error']);
    expect(code(await t.patch(`/work-categories/${sale.id}`, owner, { isActive: null }))).toEqual([400, 'validation_error']);
    expect((await t.patch(`/work-categories/${randomUUID()}`, owner, { name: 'X' })).status).toBe(404);
  });

  it('un collaborateur ou un responsable choisit, sans rien régler', async () => {
    const [general] = await offered(kossi);
    for (const s of [kossi, await t.addMember(owner, 'team_leader'), await t.addMember(owner, 'department_manager')]) {
      expect((await t.get('/work-categories', s)).status).toBe(200);
      expect((await t.get('/work-categories/all', s)).status).toBe(403);
      expect((await t.post('/work-categories', s, { name: 'X' })).status).toBe(403);
      expect((await t.patch(`/work-categories/${general.id}`, s, { isActive: false })).status).toBe(403);
    }
    expect(await names(kossi)).toEqual(['Général']);
  });

  it('chaque entreprise ne voit, ne règle et n\'utilise que les siennes', async () => {
    const other = await t.registerCompany();
    const foreign = await create('Secret', other);
    expect(await names(owner)).toEqual(['Général']);
    expect((await t.patch(`/work-categories/${foreign.id}`, owner, { name: 'Pris' })).status).toBe(404);
    const r = await declare(kossi, { categoryIds: [foreign.id] });
    expect(r.status).toBe(400);
    expect(r.body).toMatchObject(refused);
  });

  it('déclarer : une à trois catégories, dans l\'ordre choisi, avec une note facultative', async () => {
    const [general] = await offered(kossi);
    const [a, b, c] = [await create('Accueil'), await create('Livraison'), await create('Vente')];
    const r = await declare(kossi, { categoryIds: [c.id, a.id, b.id], comment: 'Inventaire' });
    expect(r.status).toBe(201);
    const chosen = [{ id: c.id, name: 'Vente' }, { id: a.id, name: 'Accueil' }, { id: b.id, name: 'Livraison' }];
    expect(r.body).toMatchObject({ categories: chosen, comment: 'Inventaire' });
    expect(r.body.history[0].hours.categories).toEqual(chosen);
    expect((await t.get(`/time-entries?from=${day(1)}&to=${day(1)}`, kossi)).body.items[0].categories).toEqual(chosen);

    for (const categoryIds of [undefined, [], [a.id, b.id, c.id, general.id], [a.id, a.id], ['x'], a.id, null]) {
      expect(code(await declare(kossi, { date: day(3), categoryIds }))).toEqual([400, 'validation_error']);
    }
    expect((await declare(kossi, { date: day(3), categoryIds: [randomUUID()] })).body).toMatchObject(refused);
  });

  it('renommer ou désactiver ne change pas les heures déjà déclarées', async () => {
    const [sale, stock] = [await create('Vente'), await create('Stock')];
    const e = (await declare(kossi, { categoryIds: [sale.id] })).body;
    await t.patch(`/work-categories/${sale.id}`, owner, { name: 'Boutique', isActive: false });
    expect((await t.get(`/time-entries/${e.id}`, kossi)).body.categories).toEqual([{ id: sale.id, name: 'Vente' }]);

    // Plus proposée pour de nouvelles heures ; une correction peut la garder, puis y renoncer pour de bon.
    expect((await declare(kossi, { date: day(2), categoryIds: [sale.id] })).body).toMatchObject(refused);
    const correct = (version: number, categoryIds: string[]) => t.put(`/time-entries/${e.id}`, kossi, { ...hours, version, categoryIds });
    const kept = await correct(1, [sale.id, stock.id]);
    expect(kept.status).toBe(200);
    expect(kept.body.categories).toEqual([{ id: sale.id, name: 'Boutique' }, { id: stock.id, name: 'Stock' }]);
    expect(kept.body.history[0].hours.categories).toEqual([{ id: sale.id, name: 'Vente' }]);
    expect((await correct(2, [stock.id])).status).toBe(200);
    expect((await correct(3, [sale.id])).body).toMatchObject(refused);

    // Annuler garde les catégories, même désactivées.
    await t.patch(`/work-categories/${stock.id}`, owner, { isActive: false });
    const cancelled = await t.post(`/time-entries/${e.id}/cancel`, kossi, { version: 3, reason: 'Erreur' });
    expect(cancelled.body).toMatchObject({ cancelled: true, durationMinutes: 0, categories: [{ id: stock.id, name: 'Stock' }] });
  });

  it('garde toujours une catégorie proposée, même si deux personnes désactivent en même temps', async () => {
    const [general] = await offered(kossi);
    const off = (s: Session, id: string) => t.patch(`/work-categories/${id}`, s, { isActive: false });
    expect(code(await off(owner, general.id))).toEqual([409, 'last_work_category']);
    expect((await t.patch(`/work-categories/${general.id}`, owner, { name: 'Atelier' })).status).toBe(200);
    const sale = await create('Vente');
    const both = await Promise.all([off(owner, general.id), off(hr, sale.id)]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await offered(kossi)).toHaveLength(1);
  });

  it('heures antérieures aux catégories : lisibles, annulables ; les corriger demande d\'en choisir une', async () => {
    const [general] = await offered(kossi);
    const legacy = async (n: number) => {
      const id = randomUUID();
      await t.db.withContext(kossi.ctx, async (trx) => {
        const at = (h: number) => new Date(`${day(n)}T${String(h).padStart(2, '0')}:00:00Z`);
        await sql`insert into worktime.time_entry (company_id, id, employee_id, work_date, started_at, ended_at)
          values (${kossi.ctx.companyId}, ${id}, ${kossi.employeeId}, ${day(n)}::date, ${at(8)}, ${at(12)})`.execute(trx);
        await sql`insert into worktime.time_entry_version (company_id, time_entry_id, version_no, started_at, ended_at, timezone, worked_minutes, activity, submitted_by_membership_id)
          values (${kossi.ctx.companyId}, ${id}, 1, ${at(8)}, ${at(12)}, 'Africa/Lome', 240, 'Chantier A', ${kossi.ctx.membershipId})`.execute(trx);
      });
      return id;
    };
    const [first, second] = [await legacy(3), await legacy(4)];
    expect((await t.get(`/time-entries/${first}`, kossi)).body).toMatchObject({ activity: 'Chantier A', categories: [] });
    expect((await t.post(`/time-entries/${first}/cancel`, kossi, { version: 1, reason: 'Erreur' })).status).toBe(200);
    const correct = (body: object) => t.put(`/time-entries/${second}`, kossi, { ...hours, date: day(4), version: 1, ...body });
    expect(code(await correct({}))).toEqual([400, 'validation_error']);
    expect((await correct({ categoryIds: [general.id] })).body.categories).toEqual([{ id: general.id, name: 'Général' }]);
  });

  it('saisie pour un collaborateur : mêmes catégories', async () => {
    const sale = await create('Vente');
    const r = await declare(hr, { employeeId: kossi.employeeId, reason: 'Sans téléphone', categoryIds: [sale.id] });
    expect([r.status, r.body.categories]).toEqual([201, [{ id: sale.id, name: 'Vente' }]]);
  });

  it('la base refuse à l\'API de supprimer une catégorie ou d\'en changer l\'entreprise', async () => {
    const run = (text: string) => t.db.withContext(owner.ctx, (trx) => trx.executeQuery({ sql: text, parameters: [], query: {} as never, queryId: {} as never }));
    await expect(run('delete from worktime.work_category')).rejects.toMatchObject({ code: '42501' });
    await expect(run('update worktime.work_category set company_id = gen_random_uuid()')).rejects.toMatchObject({ code: '42501' });
  });
});
