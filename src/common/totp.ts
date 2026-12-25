import { createHmac, timingSafeEqual } from 'crypto';

/** TOTP (RFC 6238) : SHA-1, 6 chiffres, 30 secondes ; compatible avec toutes les applications d'authentification. */
const STEP_SECONDS = 30;
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32(data: Buffer): string {
  let bits = '';
  for (const b of data) bits += b.toString(2).padStart(8, '0');
  return (bits.match(/.{1,5}/g) ?? []).map((c) => ALPHABET[parseInt(c.padEnd(5, '0'), 2)]).join('');
}

export function totpCode(secret: Buffer, step: number): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const h = createHmac('sha1', secret).update(counter).digest();
  const offset = h[h.length - 1] & 0x0f;
  return String((h.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

export const currentStep = (now = Date.now()) => Math.floor(now / 1000 / STEP_SECONDS);

/** Renvoie le pas de temps du code (tolérance : une période avant ou après), ou null s'il est faux. */
export function matchTotp(secret: Buffer, code: string, now = Date.now()): number | null {
  const given = Buffer.from(code);
  let found: number | null = null;
  for (const delta of [-1, 0, 1]) {
    const step = currentStep(now) + delta;
    const expected = Buffer.from(totpCode(secret, step));
    if (given.length === expected.length && timingSafeEqual(given, expected)) found = step;
  }
  return found;
}

export const otpauthUri = (secret: Buffer, email: string, issuer = 'Jobely Admin') =>
  `otpauth://totp/${encodeURIComponent(`${issuer}:${email}`)}?secret=${base32(secret)}&issuer=${encodeURIComponent(issuer)}`;
