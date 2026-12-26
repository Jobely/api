import { spawn } from 'child_process';
import { currentStep, totpCode } from '../src/common/totp';
import type { AdminRole } from '../src/admin/admin-rights';
import type { TestApp } from './helpers';

export const OWNER_URL = process.env.MIGRATION_DATABASE_URL ?? 'postgresql://postgres:postgres@127.0.0.1:5432/jobly_e2e';
export const ADMIN_PASSWORD = 'Admin-Motdepasse-Solide-2026';

export const fromBase32 = (s: string) => {
  const bits = [...s].map((c) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c).toString(2).padStart(5, '0')).join('');
  return Buffer.from((bits.match(/.{8}/g) ?? []).map((b) => parseInt(b, 2)));
};

/** Exécute la vraie commande, en répondant à ses questions comme un humain. */
export function createAdmin(args: string[], opts: { password?: string; confirm?: string; badCode?: boolean; env?: object } = {}) {
  return new Promise<{ code: number | null; output: string; secret?: Buffer }>((resolve) => {
    const child = spawn('node', ['scripts/create-admin.js', ...args], { env: { ...process.env, MIGRATION_DATABASE_URL: OWNER_URL, ...opts.env } });
    const password = opts.password ?? ADMIN_PASSWORD;
    let output = '';
    let secret: Buffer | undefined;
    const answered = new Set<string>();
    const reply = (prompt: string, answer: () => string) => {
      if (output.includes(prompt) && !answered.has(prompt)) { answered.add(prompt); child.stdin.write(`${answer()}\n`); }
    };
    const read = (chunk: Buffer) => {
      output += chunk;
      const m = /Clé : ([A-Z2-7]{32})/.exec(output);
      if (m) secret = fromBase32(m[1]);
      reply('minimum) : ', () => password);
      reply('Confirmer le mot de passe : ', () => opts.confirm ?? password);
      reply('chiffres affiché : ', () => (opts.badCode ? '000000' : totpCode(secret!, currentStep() - 1)));
    };
    child.stdout.on('data', read);
    child.stderr.on('data', read);
    child.on('close', (code) => resolve({ code, output, secret }));
  });
}

export interface TestAdmin { id: string; email: string; secret: Buffer; token: string }
/** Compte créé par la vraie commande avec ce rôle, puis connecté. */
export async function signedAdmin(t: TestApp, name: string, role: AdminRole): Promise<TestAdmin> {
  const { code, output, secret } = await createAdmin([name, `--role=${role}`]);
  if (code !== 0) throw new Error(output);
  const r = await t.http.post('/admin/auth/login').send({ email: name, password: ADMIN_PASSWORD, code: totpCode(secret!, currentStep()) });
  expect(r.status).toBe(200);
  const me = await t.http.get('/admin/auth/me').set('Authorization', `Bearer ${r.body.accessToken}`);
  return { id: me.body.id, email: name, secret: secret!, token: r.body.accessToken };
}
