import { parseEncryptionKey } from '../common/secret-box';

/** Configuration validée au démarrage : l'API refuse de démarrer si elle est incomplète. */
export interface AppEnv {
  nodeEnv: string;
  port: number;
  databaseUrl: string; // connexion de l'API : rôle jobly_api (soumis à la RLS)
  databaseSsl: boolean;
  dbPoolMax: number;
  jwtAccessSecret: string;
  accessTokenTtlSeconds: number;
  refreshTokenTtlDays: number;
  swaggerEnabled: boolean;
  corsOrigins: string[];
  throttleDisabled: boolean; // tests uniquement
  adminEncryptionKey?: Buffer; // absente : l'espace admin est désactivé (503)
  // Facultatifs : sans eux, l'invitation répond 503 au lieu de simuler un envoi.
  invitationUrl?: string; // page ou lien d'application ouvert par l'invité
  brevoApiKey?: string;
  brevoApiUrl: string;
  emailSenderAddress?: string;
  emailSenderName: string;
}

function required(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Variable d'environnement manquante : ${name}`);
  return v;
}

function invitationUrl(nodeEnv: string): string | undefined {
  const v = process.env.INVITATION_URL;
  if (!v) return undefined;
  if (!URL.canParse(v)) throw new Error('INVITATION_URL invalide.');
  if (nodeEnv === 'production' && new URL(v).protocol === 'http:') throw new Error('INVITATION_URL doit être en https.');
  return v;
}

export function loadEnv(): AppEnv {
  const jwtAccessSecret = required('JWT_ACCESS_SECRET');
  if (jwtAccessSecret.length < 32) {
    throw new Error('JWT_ACCESS_SECRET doit contenir au moins 32 caractères.');
  }
  const nodeEnv = process.env.NODE_ENV ?? 'development';
  return {
    nodeEnv,
    port: Number(process.env.PORT ?? 3000),
    databaseUrl: required('DATABASE_URL'),
    databaseSsl: process.env.DATABASE_SSL === 'true',
    dbPoolMax: Number(process.env.DB_POOL_MAX ?? 10),
    jwtAccessSecret,
    accessTokenTtlSeconds: Number(process.env.ACCESS_TOKEN_TTL_SECONDS ?? 900),
    refreshTokenTtlDays: Number(process.env.REFRESH_TOKEN_TTL_DAYS ?? 30),
    swaggerEnabled: (process.env.SWAGGER_ENABLED ?? (nodeEnv === 'production' ? 'false' : 'true')) === 'true',
    throttleDisabled: nodeEnv !== 'production' && process.env.THROTTLE_DISABLED === 'true',
    adminEncryptionKey: process.env.ADMIN_ENCRYPTION_KEY ? parseEncryptionKey(process.env.ADMIN_ENCRYPTION_KEY, 'ADMIN_ENCRYPTION_KEY') : undefined,
    invitationUrl: invitationUrl(nodeEnv),
    brevoApiKey: process.env.BREVO_API_KEY || undefined,
    brevoApiUrl: process.env.BREVO_API_URL || 'https://api.brevo.com',
    emailSenderAddress: process.env.EMAIL_SENDER_ADDRESS || undefined,
    emailSenderName: process.env.EMAIL_SENDER_NAME || 'Jobely',
    corsOrigins: (process.env.CORS_ORIGINS ?? '').split(',').map((s) => s.trim()).filter(Boolean),
  };
}
