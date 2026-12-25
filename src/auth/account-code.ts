import { createHmac, randomInt } from 'crypto';
import type { AppEnv } from '../config/env';

/** Code à 6 chiffres envoyé par e-mail ; délais et nombre d'essais sont tenus par la base. */
export const newAccountCode = (): string => String(randomInt(1_000_000)).padStart(6, '0');

/** Haché avec une clé du serveur : un code à 6 chiffres, ou une adresse, ne se retrouve pas depuis la base seule. */
export const accountHash = (env: AppEnv, purpose: 'password-reset' | 'email-verification', ...parts: string[]): Buffer =>
  createHmac('sha256', env.jwtAccessSecret).update([purpose, ...parts].join('\n')).digest();
