/* Pose (ou fait tourner) le mot de passe du rôle jobly_api depuis JOBLY_API_DB_PASSWORD et, s'il est fourni,
 * celui de jobly_backup (service de sauvegarde) depuis BACKUP_DB_PASSWORD.
 * Exécuté après les migrations. Le secret n'est jamais écrit dans les journaux. */
const { Client } = require('pg');

async function main() {
  const url = process.env.MIGRATION_DATABASE_URL;
  const pwd = process.env.JOBLY_API_DB_PASSWORD;
  if (!url) throw new Error('MIGRATION_DATABASE_URL manquant.');
  if (!pwd || pwd.length < 24) throw new Error('JOBLY_API_DB_PASSWORD manquant ou trop court (24 caractères minimum).');
  const backup = process.env.BACKUP_DB_PASSWORD;
  if (backup && (backup.length < 24 || backup === pwd)) throw new Error('BACKUP_DB_PASSWORD trop court (24 caractères minimum) ou identique à celui de l\'API.');
  const client = new Client({ connectionString: url, ssl: process.env.DATABASE_SSL === 'true' ? { rejectUnauthorized: false } : undefined });
  await client.connect();
  try {
    for (const [role, password] of [['jobly_api', pwd], ['jobly_backup', backup]]) {
      if (!password) continue;
      const { rows } = await client.query("select format('ALTER ROLE %I PASSWORD %L', $1::text, $2::text) as stmt", [role, password]);
      await client.query(rows[0].stmt);
      console.log(`Mot de passe du rôle ${role} mis à jour.`);
    }
  } finally {
    await client.end();
  }
}
main().catch((e) => { console.error(e.message); process.exit(1); });
