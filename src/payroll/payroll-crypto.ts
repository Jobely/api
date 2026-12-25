import { Inject, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { createHash, createHmac } from 'crypto';
import { open, seal } from '../common/secret-box';
import { APP_ENV } from '../config/config.module';
import type { AppEnv } from '../config/env';

/**
 * Chiffre les données de paie. `context` lie chaque valeur à sa ligne : elle est illisible recopiée ailleurs.
 * L'empreinte de la clé (keyId) est gardée avec la valeur, pour signaler une clé changée au lieu d'une erreur obscure.
 */
@Injectable()
export class PayrollCrypto {
  constructor(@Inject(APP_ENV) private readonly env: AppEnv) {}

  encrypt(value: object, context: string): { data: Buffer; keyId: string } {
    const { key, keyId } = this.key();
    return { data: seal(key, Buffer.from(JSON.stringify(value)), context), keyId };
  }

  decrypt<T>(data: Buffer, keyId: string, context: string): T {
    const current = this.key();
    if (keyId !== current.keyId) throw new ServiceUnavailableException({ code: 'payroll_key_mismatch', message: 'Clé de paie différente de celle des données.' });
    return JSON.parse(open(current.key, data, context).toString()) as T;
  }

  /** Empreinte à clé d'un contenu : permet de comparer sans rien révéler. */
  fingerprint(content: string): string {
    return createHmac('sha256', this.key().key).update(`fingerprint:${content}`).digest('hex').slice(0, 32);
  }

  private key(): { key: Buffer; keyId: string } {
    const key = this.env.payrollEncryptionKey;
    if (!key) throw new ServiceUnavailableException({ code: 'payroll_not_configured', message: 'Service non configuré.' });
    return { key, keyId: createHash('sha256').update(key).digest('hex').slice(0, 12) };
  }
}
