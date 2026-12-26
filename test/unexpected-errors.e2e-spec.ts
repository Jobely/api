import { ConsoleLogger, Controller, Get } from '@nestjs/common';
import { sql } from 'kysely';
import { DbService } from '../src/database/db.service';
import { asOwner, createTestApp, PASSWORD, TestApp, uniq } from './helpers';

const PRIVATE_EMAIL = 'personne.privee@demo.test';
const PRIVATE_PAY = 'salaire-450000';

/** Pannes provoquées : aucune route réelle ne lève ces erreurs. */
@Controller('panne')
class BrokenController {
  constructor(private readonly db: DbService) {}
  @Get('doublon') duplicate() { return this.db.kysely.executeQuery(sql`select platform.test_duplicate()`.compile(this.db.kysely)); }
  @Get('valeur') value() { return this.db.withAuthFlow((trx) => sql`select ${PRIVATE_PAY}::int`.execute(trx)); }
  @Get('json') json() { return JSON.parse(`${PRIVATE_EMAIL} n'est pas du JSON`); }
  @Get('code') code() { return (undefined as unknown as { salary: number }).salary; }
  @Get('objet') object() { throw { email: PRIVATE_EMAIL }; }
}

describe('Erreurs imprévues et essais simultanés', () => {
  let t: TestApp;
  let log = '';

  beforeAll(async () => {
    t = await createTestApp([BrokenController]);
    t.app.useLogger(new ConsoleLogger()); // celui de la production : le journal des tests tait les avertissements
    // Une fonction du propriétaire : PostgreSQL ne lui cache pas la ligne en cause.
    await asOwner(`create or replace function platform.test_duplicate() returns void language sql security definer as $$
      insert into platform.user_account (email, status) values ('${PRIVATE_EMAIL}', 'active'), ('${PRIVATE_EMAIL}', 'active') $$;
      grant execute on function platform.test_duplicate() to jobly_app`);
  });
  afterAll(async () => {
    await asOwner('drop function platform.test_duplicate()');
    await t.app.close();
  });
  beforeEach(() => {
    log = '';
    const capture = ((chunk: string) => { log += chunk; return true; }) as never;
    jest.spyOn(process.stderr, 'write').mockImplementation(capture);
    jest.spyOn(process.stdout, 'write').mockImplementation(capture);
  });
  afterEach(() => { jest.restoreAllMocks(); });

  it.each([
    ['doublon', '23505 · platform.user_account · user_account_email_key'],
    ['valeur', 'PostgreSQL · 22P02'],
    ['json', 'SyntaxError'],
    ['code', 'TypeError · Cannot read properties of undefined'],
    ['objet', 'valeur levée qui n\'est pas une erreur'],
  ])('panne « %s » : réponse sans détail, journal utile mais sans donnée', async (path, expected) => {
    const r = await t.http.get(`/panne/${path}?recherche=${PRIVATE_EMAIL}`);
    expect([r.status, r.body]).toEqual([500, { statusCode: 500, message: 'Internal server error' }]);
    expect(log).toContain(`GET /panne/${path} · `);
    expect(log).toContain(expected);
    expect(log).not.toContain(PRIVATE_EMAIL);
    expect(log).not.toContain(PRIVATE_PAY);
  });

  it('une demande mal formée est refusée sans rien écrire', async () => {
    const send = (type: string, body: string) => t.http.post('/auth/login').set('content-type', type).send(body);
    expect((await send('application/json', `{"password":"${PASSWORD}"`)).status).toBe(400);
    expect((await send('application/json', `{"password":"${'x'.repeat(200_000)}"}`)).status).toBe(413);
    expect((await send('application/json; charset=inconnu', '{}')).status).toBe(415);
    expect(log).toBe('');
  });

  it('une connexion à la base coupée au repos ne fait pas tomber l\'API', async () => {
    const owner = await t.registerCompany();
    await asOwner(`select pg_terminate_backend(pid) from pg_stat_activity where usename = 'jobly_api' and datname = current_database() and state = 'idle'`);
    for (let i = 0; i < 50 && !log.includes('57P01'); i++) await new Promise((r) => setTimeout(r, 20));
    expect(log).toContain('Connexion à la base perdue (57P01)');
    expect((await t.get('/me', owner)).status).toBe(200);
  });

  it('des essais simultanés ne contournent pas la limite d\'échecs', async () => {
    const owner = await t.registerCompany();
    const { email } = (await t.get('/me', owner)).body.user;
    const login = (password: string) => t.http.post('/auth/login').send({ email, password }).then((r) => r.status);
    // Le bon mot de passe part après vingt mauvais : ils sont tous en cours de vérification quand il arrive.
    const all = await Promise.all([...Array.from({ length: 20 }, (_, i) => login(`Faux-${uniq()}-${i}`)), login(PASSWORD)]);
    expect(all).not.toContain(200);
    expect(all.at(-1)).toBe(429);
    const [account] = await asOwner<{ locked: boolean }>('select locked_until > now() as locked from platform.user_account where id = $1', [owner.ctx.userId]);
    expect(account.locked).toBe(true);
  });
});
