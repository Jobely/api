import { Inject, Injectable, Logger } from '@nestjs/common';
import { createSign } from 'crypto';
import { APP_ENV } from '../config/config.module';
import type { AppEnv } from '../config/env';
import { PushMessage, PushSender } from './push-sender';

const TIMEOUT_MS = 10_000;
const SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
const AUDIENCE = 'https://oauth2.googleapis.com/token';
const MARGIN_MS = 5 * 60_000; // renouvelé avant sa fin
const LIFETIME_S = 24 * 60 * 60; // téléphone éteint : au-delà, seule la liste de l'application la montre

const base64url = (v: object) => Buffer.from(JSON.stringify(v)).toString('base64url');

/** https://firebase.google.com/docs/reference/fcm/rest/v1/projects.messages */
@Injectable()
export class FcmPushSender extends PushSender {
  private readonly logger = new Logger(FcmPushSender.name);
  private access?: { token: Promise<string>; until: number };

  constructor(@Inject(APP_ENV) private readonly env: AppEnv) { super(); }

  get configured(): boolean {
    return Boolean(this.env.firebase);
  }

  async send(m: PushMessage): Promise<'sent' | 'gone'> {
    const firebase = this.env.firebase;
    if (!firebase) throw new Error('Firebase non configuré.');
    const res = await this.post(`${firebase.messagingUrl}/v1/projects/${firebase.projectId}/messages:send`, {
      headers: { authorization: `Bearer ${await this.accessToken(firebase)}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        message: {
          fid: m.installation,
          notification: { title: m.title, body: m.body },
          data: m.notificationId ? { notificationId: m.notificationId } : {},
          android: { priority: 'HIGH', ttl: `${LIFETIME_S}s`, notification: { channel_id: 'jobely', tag: m.tag, visibility: 'PRIVATE' } },
          apns: {
            headers: { 'apns-priority': '10', 'apns-collapse-id': m.tag, 'apns-expiration': String(Math.floor(Date.now() / 1000) + LIFETIME_S) },
            payload: { aps: { sound: 'default' } },
          },
        },
      }),
    });
    if (res.ok) return 'sent';
    const error = await res.json().then((b) => (b as { error?: { status?: unknown; details?: { errorCode?: unknown }[] } } | null)?.error, () => undefined);
    const code = String(error?.details?.find((d) => d?.errorCode)?.errorCode ?? error?.status ?? '').slice(0, 60);
    // Le seul code qui demande d'oublier le téléphone ; un simple 404 peut venir d'un mauvais projet.
    if (code === 'UNREGISTERED') return 'gone';
    if (res.status === 401) this.access = undefined;
    this.logger.error(`Firebase a refusé l'envoi (HTTP ${res.status}${code ? `, ${code}` : ''})`); // jamais l'identifiant du téléphone
    throw new Error('Envoi refusé par Firebase.');
  }

  /** Jeton Google d'une heure, partagé par les envois simultanés. */
  private accessToken(firebase: NonNullable<AppEnv['firebase']>): Promise<string> {
    if (this.access && this.access.until > Date.now()) return this.access.token;
    const access = { token: this.requestToken(firebase), until: Date.now() + TIMEOUT_MS };
    access.token = access.token.catch((e) => { if (this.access === access) this.access = undefined; throw e; });
    this.access = access;
    return access.token;
  }

  private async requestToken(firebase: NonNullable<AppEnv['firebase']>): Promise<string> {
    const iat = Math.floor(Date.now() / 1000);
    const unsigned = `${base64url({ alg: 'RS256', typ: 'JWT' })}.${base64url({ iss: firebase.clientEmail, scope: SCOPE, aud: AUDIENCE, iat, exp: iat + 3600 })}`;
    const assertion = `${unsigned}.${createSign('RSA-SHA256').update(unsigned).sign(firebase.privateKey, 'base64url')}`;
    const res = await this.post(firebase.tokenUrl, { body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }) });
    const body = await res.json().catch(() => null) as { access_token?: string; expires_in?: number; error?: unknown } | null;
    if (!res.ok || !body?.access_token) {
      this.logger.error(`Google a refusé la clé Firebase (HTTP ${res.status}${body?.error ? `, ${String(body.error).slice(0, 60)}` : ''})`);
      throw new Error('Clé Firebase refusée.');
    }
    if (this.access) this.access.until = Date.now() + (body.expires_in ?? 3600) * 1000 - MARGIN_MS;
    return body.access_token;
  }

  private async post(url: string, init: RequestInit): Promise<Response> {
    try {
      return await fetch(url, { method: 'POST', ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch (e) {
      this.logger.error(`Firebase injoignable (${(e as Error).name})`);
      throw new Error('Firebase injoignable.');
    }
  }
}
