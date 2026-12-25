process.env.ALERT_EMAIL ??= 'alerte@demo.test';
import { sql } from 'kysely';
import { Client } from 'pg';
import { BackupWatchService } from '../src/backups/backup-watch.service';
import { loadEnv } from '../src/config/env';
import { asOwner, createTestApp, Session, TestApp } from './helpers';

const BACKUP_PASSWORD = 'backup-password-0123456789-abcdef';

describe('Sauvegardes', () => {
  let t: TestApp;
  let owner: Session;
  let watch: BackupWatchService;
  let backup: Client;

  beforeAll(async () => {
    t = await createTestApp();
    owner = await t.registerCompany();
    watch = t.app.get(BackupWatchService);
    await asOwner(`alter role jobly_backup password '${BACKUP_PASSWORD}'`);
    const url = new URL(process.env.DATABASE_URL!);
    url.username = 'jobly_backup'; url.password = BACKUP_PASSWORD;
    backup = new Client({ connectionString: url.href });
    await backup.connect();
  });
  afterAll(async () => { await backup.end(); await t.app.close(); });
  beforeEach(async () => {
    t.mailer.sent = []; t.mailer.fail = false;
    await asOwner('delete from platform.backup_run');
    await asOwner('delete from platform.backup_alert');
  });

  const record = (at: string) => asOwner(`insert into platform.backup_run (finished_at, object_name, size_bytes) values (now() - interval '${at}', 'quotidien/x', 10)`);

  describe('rôle de sauvegarde', () => {
    it('lit toutes les entreprises et enregistre sa réussite, sans rien pouvoir modifier d\'autre', async () => {
      const other = await t.registerCompany();
      const { rows } = await backup.query('select id from platform.company where id = any($1)', [[owner.ctx.companyId, other.ctx.companyId]]);
      expect(rows).toHaveLength(2);
      await expect(backup.query("select platform.record_backup('quotidien/a', 5)")).rejects.toMatchObject({ code: '25006' }); // lecture seule par défaut
      await backup.query('set default_transaction_read_only = off');
      await backup.query("select platform.record_backup('quotidien/a', 5)");
      for (const query of [
        "update hr.employee set first_name = 'X'", 'delete from audit.audit_log', "insert into platform.backup_run (object_name, size_bytes) values ('x', 1)",
        'create table public.x (a int)', 'set role jobly_api', 'select * from platform.missing_backup()', "alter role jobly_backup superuser",
      ]) await expect(backup.query(query)).rejects.toMatchObject({ code: '42501' });
    });

    it('l\'API ne peut ni prendre ce rôle, ni toucher à ses traces', async () => {
      for (const query of [
        'set role jobly_backup', 'select * from platform.backup_run', "select platform.record_backup('x', 1)", 'select * from platform.missing_backup()', 'select platform.backup_alert_sent()',
      ]) await expect(t.db.withContext(owner.ctx, (trx) => sql.raw(query).execute(trx))).rejects.toMatchObject({ code: '42501' });
      await expect(t.db.withScheduler((trx) => sql`select platform.record_backup('x', 1)`.execute(trx))).rejects.toMatchObject({ code: '42501' });
    });
  });

  describe('surveillance', () => {
    it('copie récente : rien', async () => {
      await record('25 hours');
      expect(await watch.run()).toBe(false);
      expect(t.mailer.sent).toEqual([]);
    });

    it('aucune depuis 26 heures : une alerte par jour, jusqu\'à la copie suivante', async () => {
      await record('27 hours');
      expect(await watch.run()).toBe(true);
      expect(await watch.run()).toBe(false);
      expect(t.mailer.sent).toHaveLength(1);
      expect(t.mailer.sent[0].to.email).toBe('alerte@demo.test');
      expect(t.mailer.sent[0].text).toContain('La dernière copie date du');
      await asOwner("update platform.backup_alert set sent_at = now() - interval '25 hours'");
      expect(await watch.run()).toBe(true);
      await record('1 minute');
      await asOwner('delete from platform.backup_alert');
      expect(await watch.run()).toBe(false);
    });

    it('jamais aucune copie : le dit ; envoi en échec : retenté', async () => {
      t.mailer.fail = true;
      await expect(watch.run()).rejects.toThrow();
      t.mailer.fail = false;
      expect(await watch.run()).toBe(true);
      expect(t.mailer.sent[0].text).toContain('Aucune copie n\'a encore été enregistrée');
    });
  });

  it('AUTOMATIC_TASKS=off arrête les tâches ; une adresse d\'alerte invalide empêche le démarrage', () => {
    const saved = { ...process.env };
    try {
      process.env.NODE_ENV = 'development';
      expect(loadEnv().automaticTasks).toBe(true);
      process.env.AUTOMATIC_TASKS = 'off';
      expect(loadEnv().automaticTasks).toBe(false);
      process.env.ALERT_EMAIL = 'pas une adresse';
      expect(() => loadEnv()).toThrow('ALERT_EMAIL invalide.');
    } finally { process.env = saved; }
  });
});
