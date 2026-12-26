import { sql } from 'kysely';
import { inflateSync } from 'zlib';
import { asOwner, createTestApp, PASSWORD, Session, TestApp } from './helpers';

type Member = Session & { employeeId: string };
interface Item { id: string; field: string | null; value: string | null; status: string; answer: string | null; current: string | null; own: boolean; canDecide: boolean; employee: { id: string; archived: boolean } }

const day = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);

describe('Mes données : rectification et export', () => {
  let t: TestApp;
  let owner: Session;
  let kossi: Member;
  let hr: Member;
  beforeAll(async () => { t = await createTestApp(); });
  beforeEach(async () => {
    owner = await t.registerCompany();
    kossi = await t.addMember(owner, 'employee');
    hr = await t.addMember(owner, 'hr_manager');
  });
  afterAll(async () => { await t.app.close(); });

  const code = (r: { status: number; body: { code?: string } }) => [r.status, r.body.code];
  const rule = (r: { status: number; body: { fields?: { field: string }[] } }) => [r.status, r.body.fields?.[0].field];
  const ask = (s: Session, body: object) => t.post('/me/data-requests', s, body);
  const asked = async (s: Session, body: object): Promise<string> => {
    const r = await ask(s, body);
    expect(r.status).toBe(201);
    return (r.body.items as Item[]).find((i) => i.status === 'received')!.id;
  };
  const toHandle = async (s: Session, state = 'open'): Promise<Item[]> => (await t.get(`/data-requests?state=${state}`, s)).body.items;
  const fileOf = async (id: string) => (await t.get(`/employees/${id}`, owner)).body;
  const kinds = async (s: Session) => ((await t.get('/notifications', s)).body.items as { kind: string; read: boolean }[]).filter((n) => n.kind.startsWith('team.data')).map((n) => [n.kind, n.read]);
  const audits = async () => (await asOwner<{ action: string; details: object }>(
    'select action, details from audit.audit_log where company_id = $1 and (action like \'data_request.%\' or action like \'account.data%\') order by id', [owner.ctx.companyId]));

  describe('rectification', () => {
    it('demander, accepter : la fiche est corrigée, chacun est prévenu, le journal ne garde aucune valeur', async () => {
      const mine = await ask(kossi, { field: 'jobTitle', value: '  Chef de chantier ', message: 'Changé en mars' });
      expect(mine.status).toBe(201);
      expect(mine.body.file).toMatchObject({ firstName: 'Kossi', jobTitle: null });
      expect(mine.body.items).toEqual([expect.objectContaining({ field: 'jobTitle', value: 'Chef de chantier', message: 'Changé en mars', status: 'received', answer: null })]);
      expect(await kinds(hr)).toEqual([['team.data_requested', false]]);
      expect(await kinds(owner)).toEqual([['team.data_requested', false]]);
      expect((await t.get('/data-requests/todo', hr)).body).toEqual({ open: 1 });

      const [r] = await toHandle(hr);
      expect(r).toMatchObject({ current: null, own: false, canDecide: true, employee: { id: kossi.employeeId, archived: false } });
      const done = await t.post(`/data-requests/${r.id}/accept`, hr);
      expect([done.status, done.body.status, done.body.current, done.body.handledBy]).toEqual([200, 'fulfilled', 'Chef de chantier', 'Kossi Mensah']);
      expect((await fileOf(kossi.employeeId)).jobTitle).toBe('Chef de chantier');
      expect(await kinds(kossi)).toEqual([['team.data_answered', false]]);
      expect(await kinds(owner)).toEqual([['team.data_requested', true]]);
      expect(await toHandle(hr)).toEqual([]);
      expect(await toHandle(hr, 'closed')).toHaveLength(1);
      expect(await audits()).toEqual([
        { action: 'data_request.created', details: { field: 'jobTitle' } }, { action: 'data_request.accepted', details: { field: 'jobTitle' } }]);
      expect(code(await t.post(`/data-requests/${r.id}/refuse`, owner, { answer: 'Trop tard' }))).toEqual([409, 'data_request_closed']);
    });

    it('refuser : motif obligatoire, lu par la personne, fiche inchangée', async () => {
      const id = await asked(kossi, { field: 'lastName', value: 'Mensa' });
      expect(rule(await t.post(`/data-requests/${id}/refuse`, owner))).toEqual([400, 'answer']);
      expect((await t.post(`/data-requests/${id}/refuse`, owner, { answer: 'Votre pièce d\'identité indique Mensah' })).status).toBe(200);
      const [mine] = (await t.get('/me/data-requests', kossi)).body.items;
      expect(mine).toMatchObject({ status: 'rejected', answer: 'Votre pièce d\'identité indique Mensah', handledBy: 'Amina Koffi' });
      expect((await fileOf(kossi.employeeId)).lastName).toBe('Mensah');
    });

    it('effacer une information facultative, corriger une date', async () => {
      await t.patch(`/employees/${kossi.employeeId}`, owner, { workPhone: '+228 90 00 00 00' });
      const phone = await asked(kossi, { field: 'workPhone', value: null });
      expect((await t.post(`/data-requests/${phone}/accept`, owner)).status).toBe(200);
      const date = await asked(kossi, { field: 'hiredOn', value: '2025-02-01' });
      expect((await t.post(`/data-requests/${date}/accept`, owner, { answer: 'Corrigé' })).status).toBe(200);
      expect(await fileOf(kossi.employeeId)).toMatchObject({ workPhone: null, hiredOn: '2025-02-01' });
    });

    it('demande libre : notée comme traitée, sans toucher à la fiche', async () => {
      const before = await fileOf(kossi.employeeId);
      const id = await asked(kossi, { message: 'Mes heures du 3 mars sont fausses' });
      expect((await t.post(`/data-requests/${id}/accept`, hr, { answer: 'Corrigé avec vous' })).body.status).toBe('fulfilled');
      expect(await fileOf(kossi.employeeId)).toEqual(before);
    });

    it('refuse une valeur vide, inchangée, mal formée ou un champ interdit', async () => {
      expect(rule(await ask(kossi, {}))).toEqual([400, 'message']);
      expect(rule(await ask(kossi, { value: 'x' }))).toEqual([400, 'value']);
      expect(rule(await ask(kossi, { field: 'firstName', value: ' ' }))).toEqual([400, 'value']);
      expect(rule(await ask(kossi, { field: 'firstName', value: 'Kossi' }))).toEqual([400, 'value']);
      expect(rule(await ask(kossi, { field: 'workEmail', value: 'pas-un-email' }))).toEqual([400, 'value']);
      expect(rule(await ask(kossi, { field: 'hiredOn', value: '2026-02-31' }))).toEqual([400, 'value']);
      expect(rule(await ask(kossi, { field: 'departmentId', value: 'x' }))).toEqual([400, 'field']);
      expect((await ask(kossi, { field: 'jobTitle', value: 'A', employeeId: hr.employeeId })).status).toBe(400);
    });

    it('une seule demande en attente par information ; la retirer permet de recommencer', async () => {
      const id = await asked(kossi, { field: 'jobTitle', value: 'Maçon' });
      expect(code(await ask(kossi, { field: 'jobTitle', value: 'Peintre' }))).toEqual([409, 'data_request_pending']);
      expect((await t.post(`/me/data-requests/${id}/withdraw`, hr)).status).toBe(404);
      const r = await t.post(`/me/data-requests/${id}/withdraw`, kossi);
      expect([r.status, r.body.items[0].status]).toEqual([200, 'withdrawn']);
      expect(await kinds(hr)).toEqual([['team.data_requested', true]]);
      expect(code(await t.post(`/data-requests/${id}/accept`, hr))).toEqual([409, 'data_request_closed']);
      expect((await ask(kossi, { field: 'jobTitle', value: 'Peintre' })).status).toBe(201);
    });

    it('nul ne traite sa propre demande, sauf le propriétaire', async () => {
      const id = await asked(hr, { field: 'jobTitle', value: 'Directrice' });
      expect((await toHandle(hr))[0]).toMatchObject({ own: true, canDecide: false });
      expect((await t.get('/data-requests/todo', hr)).body).toEqual({ open: 0 });
      expect(code(await t.post(`/data-requests/${id}/accept`, hr))).toEqual([403, 'own_data_request_forbidden']);
      expect((await fileOf(hr.employeeId)).jobTitle).toBeNull();
      expect((await t.post(`/data-requests/${id}/accept`, owner)).status).toBe(200);
      const own = await asked(owner, { field: 'jobTitle', value: 'Gérante' });
      expect((await t.post(`/data-requests/${own}/accept`, owner)).status).toBe(200);
    });

    it('un refus de la fiche annule toute la décision', async () => {
      await t.addEmployee(owner, { number: 'M-1' });
      const id = await asked(kossi, { field: 'employeeNumber', value: 'M-1' });
      expect(code(await t.post(`/data-requests/${id}/accept`, owner))).toEqual([409, 'employee_number_taken']);
      expect(await toHandle(owner)).toHaveLength(1);
      expect((await t.post(`/employees/${kossi.employeeId}/archive`, owner)).status).toBe(200);
      expect((await toHandle(owner))[0].employee.archived).toBe(true);
      expect(code(await t.post(`/data-requests/${id}/accept`, owner))).toEqual([409, 'employee_archived']);
      expect((await t.post(`/data-requests/${id}/refuse`, owner, { answer: 'Personne partie' })).status).toBe(200);
    });

    it('sans le droit : refus ; autre entreprise : rien, même en base', async () => {
      const id = await asked(kossi, { field: 'jobTitle', value: 'Maçon' });
      const chief = await t.addLeader(owner, [kossi.employeeId]);
      for (const s of [kossi, chief]) {
        expect(code(await t.get('/data-requests', s))).toEqual([403, 'permission_denied']);
        expect(code(await t.post(`/data-requests/${id}/accept`, s))).toEqual([403, 'permission_denied']);
      }
      expect((await t.http.get('/me/data-requests')).status).toBe(401);
      const other = await t.registerCompany();
      expect(await toHandle(other)).toEqual([]);
      expect((await t.post(`/data-requests/${id}/accept`, other)).status).toBe(404);
      const count = (s: Session) => t.db.withContext(s.ctx, async (trx) => (await sql<{ n: number }>`select count(*)::integer as n from platform.data_request`.execute(trx)).rows[0].n);
      expect([await count(other), await count(chief), await count(kossi), await count(hr)]).toEqual([0, 0, 1, 1]);
      // Accepter la sienne en écrivant directement : la base refuse aussi.
      await expect(t.db.withContext(kossi.ctx, (trx) => sql`update platform.data_request set status = 'fulfilled' where id = ${id}`.execute(trx))).rejects.toMatchObject({ code: 'JB071' });
      await expect(t.db.withContext(kossi.ctx, (trx) => sql`delete from platform.data_request`.execute(trx))).rejects.toMatchObject({ code: '42501' });
    });
  });

  describe('export', () => {
    const confirmPassword = (s: Session) => t.post('/auth/confirm-password', s, { password: PASSWORD });
    const download = (s: Session, lang = 'fr') => t.get(`/me/export?lang=${lang}`, s).buffer(true).parse((res, done) => {
      const parts: Buffer[] = [];
      res.on('data', (c: Buffer) => parts.push(c)).on('end', () => done(null, Buffer.concat(parts)));
    });
    /** Texte du PDF : caractères retrouvés par la table ToUnicode de chaque police. */
    const textOf = (pdf: Buffer): string => {
      const raw = pdf.toString('latin1');
      const objects = new Map([...raw.matchAll(/(\d+) 0 obj\n([\s\S]*?)\nendobj/g)].map((m) => [m[1], m[2]]));
      const stream = (body: string) => {
        const start = /stream\r?\n/.exec(body)!;
        const content = body.slice(start.index + start[0].length, start.index + start[0].length + Number(/\/Length (\d+)/.exec(body)![1]));
        return /FlateDecode/.test(body) ? inflateSync(Buffer.from(content, 'latin1')).toString('latin1') : content;
      };
      const fonts = new Map<string, Map<string, string>>();
      for (const [, body] of objects) {
        for (const f of body.matchAll(/\/(F\d+) (\d+) 0 R/g)) {
          const unicode = /\/ToUnicode (\d+) 0 R/.exec(objects.get(f[2]) ?? '');
          if (!unicode) continue;
          const map = new Map<string, string>();
          for (const range of stream(objects.get(unicode[1])!).matchAll(/<([0-9a-f]{4})> <[0-9a-f]{4}> \[([^\]]*)\]/gi)) {
            [...range[2].matchAll(/<([0-9a-f ]+)>/gi)].forEach((u, i) => map.set((parseInt(range[1], 16) + i).toString(16).padStart(4, '0'),
              Buffer.from(u[1].replace(/ /g, ''), 'hex').swap16().toString('utf16le')));
          }
          fonts.set(f[1], map);
        }
      }
      let out = '';
      for (const [, body] of objects) {
        if (!body.includes('stream') || /\/(ToUnicode|Type|Length1|CIDInit)/.test(body.split('stream')[0])) continue;
        const content = stream(body);
        if (!content.includes(' Tf')) continue;
        let font: Map<string, string> | undefined;
        for (const m of content.matchAll(/\/(F\d+) [\d.]+ Tf|\[([^\]]*)\] TJ|(ET)/g)) {
          if (m[1]) font = fonts.get(m[1]);
          else if (m[3]) out += '\n';
          else for (const hex of m[2].matchAll(/<([0-9a-f]+)>/gi)) out += hex[1].match(/.{4}/g)!.map((g) => font?.get(g.toLowerCase()) ?? '?').join('');
        }
      }
      return out.replace(/\u00a0/g, ' ');
    };

    it('exige le mot de passe, puis donne ses données et elles seules', async () => {
      expect(code(await t.get('/me/export', kossi))).toEqual([403, 'password_confirmation_required']);
      const other = await t.addMember(owner, 'employee');
      await asOwner('update hr.employee set last_name = \'Etranger\' where id = $1', [other.employeeId]);
      await t.patch(`/employees/${kossi.employeeId}`, owner, { jobTitle: 'Maçon', hiredOn: '2025-02-01' });
      expect((await t.declareHours(kossi, { date: day(1), start: '08:00', end: '12:00', breakMinutes: 30, comment: 'Livraison au port' })).status).toBe(201);
      expect((await t.declareHours(other, { date: day(1), start: '08:00', end: '12:00', breakMinutes: 0, comment: 'Secret du voisin' })).status).toBe(201);
      await t.addGroup(owner, [kossi.employeeId], [], 'Atelier nord');
      await asked(kossi, { field: 'jobTitle', value: 'Chef maçon' });

      for (const [m, text] of [[kossi, 'Question à Jobe'], [other, 'Question du voisin']] as const) {
        await asOwner(`with c as (insert into platform.ai_conversation (company_id, membership_id) values ($1, $2) returning company_id, id)
          insert into platform.ai_message (company_id, conversation_id, role, content) select company_id, id, 'user', $3 from c`, [m.ctx.companyId, m.ctx.membershipId, text]);
      }

      expect((await confirmPassword(kossi)).status).toBe(204);
      const r = await download(kossi);
      expect(r.status).toBe(200);
      expect(r.headers['content-type']).toBe('application/pdf');
      expect(r.headers['cache-control']).toBe('no-store');
      expect(r.headers['content-disposition']).toMatch(/^attachment; filename="mes-donnees-\d{4}-\d{2}-\d{2}\.pdf"$/);
      const text = textOf(r.body);
      for (const expected of ['Mes données personnelles', 'Mensah', 'Maçon', '1er février 2025', 'Atelier nord', 'Livraison au port', '3 h 30', 'pause 30 min', 'Général', 'Chef maçon', 'Aucune paie validée', 'Connexion', 'Échanges avec Jobe', 'Question à Jobe']) {
        expect(text).toContain(expected);
      }
      expect(text).not.toContain('Etranger');
      expect(text).not.toContain('Secret du voisin');
      expect(text).not.toContain('Question du voisin');
      expect((await audits()).at(-1)).toEqual({ action: 'account.data_exported', details: {} });

      const english = textOf((await download(kossi, 'en')).body);
      expect(english).toContain('My personal data');
      expect(english).toContain('General');
    });

    it('contient ses paies validées et ses versements, pas une paie en préparation', async () => {
      const month = new Date(Date.now() - 40 * 86_400_000).toISOString().slice(0, 7);
      const people = [kossi, hr];
      await confirmPassword(owner);
      for (const [i, p] of people.entries()) {
        const r = await t.post(`/payroll/compensations/${p.employeeId}`, owner, { type: 'monthly_salary', amount: i ? '777000' : '150000', effectiveFrom: `${month}-01` });
        expect(r.status).toBe(201);
      }
      const seen = async (id: string) => {
        const pay = ((await t.get(`/payroll/months/${month}`, owner)).body.items as { employee?: { id: string }; id?: string; version: string }[]).find((x) => (x.employee?.id ?? x.id) === id)!;
        return { employeeId: id, version: pay.version };
      };
      expect((await t.post(`/payroll/months/${month}/validate`, owner, { items: [await seen(kossi.employeeId)] })).status).toBe(200);
      expect((await t.post(`/payroll/months/${month}/payouts`, owner, {
        items: [{ employeeId: kossi.employeeId, remaining: '150000', amount: '100000' }], paidOn: day(1), method: 'mobile_money', reference: 'MM-42' })).status).toBe(200);
      await confirmPassword(kossi);
      const text = textOf((await download(kossi)).body);
      for (const expected of ['Paies validées', 'Salaire mensuel', '150 000', '100 000', 'Mobile money', 'MM-42']) expect(text.replace(/[\u202f]/g, ' ')).toContain(expected);
      await confirmPassword(hr);
      const pending = textOf((await download(hr)).body);
      expect(pending).toContain('Aucune paie validée');
      expect(pending.replace(/\s/g, '')).not.toContain('777000');
    });

    it('reste possible quand l\'abonnement est terminé', async () => {
      await confirmPassword(kossi);
      await t.setSubscription(owner, 'expired');
      expect(code(await t.get('/me/data-requests', kossi))).toEqual([402, 'subscription_restricted']);
      expect((await download(kossi)).status).toBe(200);
    });
  });
});
