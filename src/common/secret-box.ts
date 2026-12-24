import { createCipheriv, createDecipheriv, randomBytes } from 'crypto';

/** Clé AES-256 fournie en base64 (32 octets) : `openssl rand -base64 32`. */
export function parseEncryptionKey(value: string, name: string): Buffer {
  const key = Buffer.from(value, 'base64');
  if (key.length !== 32) throw new Error(`${name} doit contenir 32 octets en base64.`);
  return key;
}

/** AES-256-GCM. `context` lie le secret à son propriétaire : il ne peut pas être recopié sur une autre ligne. */
export function seal(key: Buffer, plain: Buffer, context: string): Buffer {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv).setAAD(Buffer.from(context));
  const data = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), data]);
}

export function open(key: Buffer, box: Buffer, context: string): Buffer {
  const decipher = createDecipheriv('aes-256-gcm', key, box.subarray(0, 12)).setAAD(Buffer.from(context));
  decipher.setAuthTag(box.subarray(12, 28));
  return Buffer.concat([decipher.update(box.subarray(28)), decipher.final()]);
}
