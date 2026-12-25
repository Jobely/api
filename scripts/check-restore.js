/* Contrôle une base restaurée avant de l'ouvrir : version, rôles, isolation entre entreprises et lecture des données chiffrées.
 * Ne modifie rien et n'affiche aucune donnée personnelle ni aucun montant. usage : node scripts/check-restore.js
 * RESTORE_DATABASE_URL (propriétaire), et les clés PAYROLL_, ACCOUNT_ et ADMIN_ENCRYPTION_KEY de la production. */
const { createHash } = require('crypto');
const { readdirSync } = require('fs');
const { join } = require('path');
const { Client } = require('pg');
const { open, parseEncryptionKey } = require('../dist/common/secret-box');
const { compensationContext } = require('../dist/payroll/pay-sources');

let failed = 0;
function report(ok, label, detail = '') {
  if (!ok) failed++;
  console.log(`${ok ? '✓' : '✗'} ${label}${detail ? ` : ${detail}` : ''}`);
}

/** Relit toutes les valeurs : une seule illisible est une erreur. */
function checkKey(name, label, rows, read) {
  if (rows.length === 0) return report(true, label, 'aucune donnée');
  if (!process.env[name]) return report(false, label, `${name} manquante, ${rows.length} valeur(s) non vérifiée(s)`);
  let unreadable = 0;
  try {
    const key = parseEncryptionKey(process.env[name], name);
    for (const r of rows) { try { read(key, r); } catch { unreadable++; } }
  } catch { unreadable = rows.length; }
  report(unreadable === 0, label, unreadable ? `${unreadable} illisible(s) sur ${rows.length}, ${unreadable === rows.length ? `${name} n'est pas la bonne clé` : 'données abîmées ou clé changée en cours de route'}` : `${rows.length} relue(s)`);
}

async function main() {
  if (!process.env.RESTORE_DATABASE_URL) throw new Error('RESTORE_DATABASE_URL manquante.');
  const db = new Client({ connectionString: process.env.RESTORE_DATABASE_URL, ssl: process.env.DATABASE_SSL === 'true' ? { rejectUnauthorized: false } : undefined });
  await db.connect();
  const all = async (q, p) => (await db.query(q, p)).rows;
  try {
    await db.query('begin read only');
    const [{ name }] = await all('select name from pgmigrations order by id desc limit 1');
    const latest = readdirSync(join(__dirname, '../migrations')).filter((f) => f.endsWith('.sql')).sort().pop().replace(/\.sql$/, '');
    report(name <= latest, 'Version de la base', name === latest ? name : name < latest ? `${name}, migrations à appliquer jusqu'à ${latest}` : `${name}, plus récente que ce code (${latest})`);

    // Une base migrée mais jamais restaurée passerait tous les autres contrôles.
    const [{ n: count }] = await all('select count(*)::int as n from platform.company');
    report(count > 0, 'Données présentes', count ? `${count} entreprise(s)` : 'aucune entreprise, la copie n\'a pas été restaurée dans cette base');

    const roles = await all(`select rolname, rolsuper or (rolbypassrls and rolname <> 'jobly_backup') as unsafe from pg_roles where rolname like 'jobly\\_%'`);
    const missing = ['jobly_api', 'jobly_app', 'jobly_billing', 'jobly_payroll', 'jobly_platform_admin', 'jobly_scheduler', 'jobly_backup'].filter((r) => !roles.some((x) => x.rolname === r));
    report(!missing.length && !roles.some((r) => r.unsafe), 'Rôles', missing.length ? `absents : ${missing.join(', ')}` : 'présents, aucun ne contourne l\'isolation pour l\'API');

    const open_ = await all(`
      select n.nspname || '.' || c.relname as t from pg_class c join pg_namespace n on n.oid = c.relnamespace
      join pg_attribute a on a.attrelid = c.oid and a.attname = 'company_id' and not a.attisdropped
      where c.relkind in ('r','p') and not (c.relrowsecurity and c.relforcerowsecurity)`);
    report(!open_.length, 'Isolation active sur chaque table d\'entreprise', open_.map((r) => r.t).join(', '));

    const companies = await all('select id from platform.company order by created_at limit 20');
    await db.query('set local role jobly_api');
    const [{ n: outside }] = await all('select count(*)::int as n from hr.employee');
    let leaks = 0;
    for (const { id } of companies) {
      await db.query("select set_config('app.current_company', $1, true)", [id]);
      const [{ n }] = await all('select count(*)::int as n from hr.employee where company_id <> $1', [id]);
      leaks += n;
    }
    await db.query('reset role');
    report(outside === 0 && leaks === 0, 'Isolation essayée avec le rôle de l\'API', `${companies.length} entreprise(s)`);

    checkKey('PAYROLL_ENCRYPTION_KEY', 'Rémunérations', await all(`
      select v.company_id as "companyId", v.arrangement_id as id, v.version_no as no, v.effective_from::text as "from", v.parameters_enc as data, v.key_id as "keyId"
      from payroll.compensation_arrangement_version v where v.parameters_enc is not null`), (key, r) => {
      if (createHash('sha256').update(key).digest('hex').slice(0, 12) !== r.keyId) throw new Error('clé');
      JSON.parse(open(key, r.data, compensationContext(r, r.id, r.no, r.from)).toString());
    });
    checkKey('ACCOUNT_ENCRYPTION_KEY', 'Double authentification', await all(`select user_id as id, secret_enc as data from platform.mfa_factor where factor_type = 'totp'`),
      (key, r) => open(key, r.data, `mfa-totp:${r.id}`));
    checkKey('ADMIN_ENCRYPTION_KEY', 'Comptes de l\'équipe Jobely', await all('select email::text as email, totp_secret_enc as data from platform.admin_account'),
      (key, r) => open(key, r.data, `admin-totp:${r.email}`));

    const [c] = await all(`select (select count(*) from platform.company)::int as companies, (select count(*) from hr.employee)::int as employees,
      (select count(*) from platform.device_session where revoked_at is null)::int as sessions, (select max(occurred_at) from audit.audit_log) as last`);
    report(c.sessions === 0, 'Anciennes sessions fermées');
    console.log(`Contenu : ${c.companies} entreprise(s), ${c.employees} fiche(s). Dernière opération enregistrée : ${c.last ? c.last.toISOString() : 'aucune'}.`);
    console.log('Tout ce qui a été fait après cette date est à reprendre (README, « Restaurer »).');
  } finally {
    await db.end();
  }
  if (failed) { console.error(`${failed} contrôle(s) en échec : ne pas ouvrir cette base aux utilisateurs.`); process.exit(1); }
}
main().catch((e) => { console.error(`Contrôle interrompu : ${e.message}`); process.exit(1); });
