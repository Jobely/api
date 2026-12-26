/* Crée un administrateur de la plateforme (ou réinitialise ses accès avec --reset, ou le désactive avec --disable).
 * Usage : node scripts/create-admin.js <e-mail> [--reset | --disable] [--role=owner|manager|support|viewer]
 * Sans --role : « owner » s'il n'y en a aucun d'actif, sinon « viewer » (lecture seule). --reset garde le rôle, sauf --role.
 * Exige MIGRATION_DATABASE_URL (propriétaire) et ADMIN_ENCRYPTION_KEY : l'API n'a pas ce droit.
 * Rien n'est enregistré tant que l'application d'authentification n'a pas fourni un code valide. */
const { randomBytes } = require('crypto');
const readline = require('readline');
const { Writable } = require('stream');
const argon2 = require('argon2');
const { Client } = require('pg');
const { matchTotp, otpauthUri, base32 } = require('../dist/common/totp');
const { parseEncryptionKey, seal } = require('../dist/common/secret-box');

/** Mêmes rôles que src/admin/admin-rights.ts. */
const ROLES = ['owner', 'manager', 'support', 'viewer'];

const out = new Writable({ write(chunk, _e, cb) { if (!out.muted) process.stdout.write(chunk); cb(); } });
const rl = readline.createInterface({ input: process.stdin, output: out, terminal: process.stdin.isTTY });
const lines = rl[Symbol.asyncIterator]();
async function ask(label, hidden) {
  process.stdout.write(label);
  out.muted = Boolean(hidden);
  const { value, done } = await lines.next();
  out.muted = false;
  if (hidden) process.stdout.write('\n');
  if (done) throw new Error('Saisie interrompue.');
  return value;
}

async function main() {
  const args = process.argv.slice(2);
  const role = args.find((a) => a.startsWith('--role='))?.slice('--role='.length);
  const flags = args.filter((a) => a.startsWith('--') && !a.startsWith('--role='));
  const flag = flags[0];
  const email = (args.find((a) => !a.startsWith('--')) ?? '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || flags.length > 1 || (flag && !['--reset', '--disable'].includes(flag))
    || (role !== undefined && (!ROLES.includes(role) || flag === '--disable'))) {
    throw new Error(`Usage : node scripts/create-admin.js <e-mail> [--reset | --disable] [--role=${ROLES.join('|')}]`);
  }
  if (!process.env.MIGRATION_DATABASE_URL) throw new Error('MIGRATION_DATABASE_URL manquant.');
  const client = new Client({
    connectionString: process.env.MIGRATION_DATABASE_URL,
    ssl: process.env.DATABASE_SSL === 'true' ? { rejectUnauthorized: false } : undefined,
  });
  await client.connect();
  try {
    const existing = (await client.query('select id, role from platform.admin_account where email = $1', [email])).rows[0];
    if (!flag && existing) throw new Error('Cet administrateur existe déjà (utiliser --reset pour réinitialiser ses accès).');
    if (flag && !existing) throw new Error('Administrateur introuvable.');

    let credentials = null;
    if (flag !== '--disable') {
      const key = parseEncryptionKey(process.env.ADMIN_ENCRYPTION_KEY ?? '', 'ADMIN_ENCRYPTION_KEY');
      const password = await ask('Mot de passe (14 caractères minimum) : ', true);
      if (password.length < 14 || password.length > 128) throw new Error('Mot de passe : 14 à 128 caractères.');
      if ((await ask('Confirmer le mot de passe : ', true)) !== password) throw new Error('Les mots de passe diffèrent.');
      const secret = randomBytes(20);
      console.log(`\nAjoutez ce compte dans votre application d'authentification :\n  Clé : ${base32(secret)}\n  Lien : ${otpauthUri(secret, email)}\n`);
      const step = matchTotp(secret, (await ask('Code à 6 chiffres affiché : ')).trim());
      if (step === null) throw new Error('Code incorrect : rien n\'a été enregistré.');
      credentials = [await argon2.hash(password, { type: argon2.argon2id }), seal(key, secret, `admin-totp:${email}`), step];
    }

    await client.query('begin');
    let id = existing?.id;
    const given = role ?? existing?.role
      ?? ((await client.query("select 1 from platform.admin_account where role = 'owner' and status = 'active'")).rowCount ? 'viewer' : 'owner');
    if (!id) {
      id = (await client.query(`insert into platform.admin_account (email, password_hash, totp_secret_enc, last_totp_step, role)
        values ($1, $2, $3, $4, $5) returning id`, [email, ...credentials, given])).rows[0].id;
    } else if (credentials) {
      await client.query(`update platform.admin_account set password_hash = $2, totp_secret_enc = $3, last_totp_step = $4,
        role = $5, status = 'active', failed_login_count = 0, locked_until = null where id = $1`, [id, ...credentials, given]);
    } else {
      await client.query(`update platform.admin_account set status = 'disabled' where id = $1`, [id]);
    }
    await client.query('update platform.admin_session set revoked_at = now() where admin_id = $1 and revoked_at is null', [id]);
    const action = flag === '--disable' ? 'admin.disabled' : flag === '--reset' ? 'admin.reset' : 'admin.created';
    await client.query(`insert into audit.audit_log (action, resource_type, resource_id, details) values ($1, 'admin_account', $2, $3)`, [action, id, JSON.stringify(credentials ? { role: given } : {})]);
    await client.query('commit');
    console.log({ 'admin.created': 'Administrateur créé.', 'admin.reset': 'Accès réinitialisés.', 'admin.disabled': 'Administrateur désactivé.' }[action] + (credentials ? ` Rôle : ${given}.` : ''));
  } finally {
    await client.end();
  }
}
main().then(() => process.exit(0), (e) => { console.error(e.message); process.exit(1); });
