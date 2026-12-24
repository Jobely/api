/* Pose (ou fait tourner) le mot de passe du rôle jobly_api depuis JOBLY_API_DB_PASSWORD.
 * Exécuté après les migrations. Le secret n'est jamais écrit dans les journaux. */
const { Client } = require('pg');

async function main() {
  const url = process.env.MIGRATION_DATABASE_URL;
  const pwd = process.env.JOBLY_API_DB_PASSWORD;
  if (!url) throw new Error('MIGRATION_DATABASE_URL manquant.');
  if (!pwd || pwd.length < 24) throw new Error('JOBLY_API_DB_PASSWORD manquant ou trop court (24 caractères minimum).');
  const client = new Client({ connectionString: url, ssl: process.env.DATABASE_SSL === 'true' ? { rejectUnauthorized: false } : undefined });
  await client.connect();
  try {
    const { rows } = await client.query("select format('ALTER ROLE jobly_api PASSWORD %L', $1::text) as stmt", [pwd]);
    await client.query(rows[0].stmt);
    console.log('Mot de passe du rôle jobly_api mis à jour.');
  } finally {
    await client.end();
  }
}
main().catch((e) => { console.error(e.message); process.exit(1); });
