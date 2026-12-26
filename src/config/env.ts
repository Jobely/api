import { createPrivateKey, KeyObject } from 'crypto';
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
  automaticTasks: boolean; // non : ni rappel, ni notification, ni crédit de congés (tests, ou contrôle d'une base restaurée)
  paymentProvider: 'none' | 'test' | 'fedapay'; // none : le paiement répond 503
  fedapay?: { secretKey: string; webhookSecret?: string; apiUrl: string };
  webAppUrl?: string; // site des responsables ; absent : après un paiement, on revient au site soi-même
  publicApiUrl?: string; // adresse de l'API vue du téléphone (page de paiement de test)
  adminEncryptionKey?: Buffer; // absente : l'espace admin est désactivé (503)
  accountEncryptionKey?: Buffer; // double authentification ; absente : elle ne peut pas être activée, et un compte protégé ne peut pas se connecter (503)
  payrollEncryptionKey?: Buffer; // chiffre les rémunérations ; absente : la paie répond 503
  firebase?: { projectId: string; clientEmail: string; privateKey: KeyObject; messagingUrl: string; tokenUrl: string }; // absent : pas de notification sur le téléphone
  assistant?: { accountId: string; token: string; model: string; apiUrl: string }; // Jobe (Cloudflare Workers AI) ; absent : 503
  assistantDailyTotal: number; // messages par jour, toutes entreprises confondues : protège le quota gratuit
  // Facultatifs : sans eux, l'invitation répond 503 au lieu de simuler un envoi.
  invitationUrl?: string; // page web ouverte par l'invité (/invitation/)
  appStoreUrl?: string; // absentes tant que l'application n'est pas publiée : la page le dit
  playStoreUrl?: string;
  brevoApiKey?: string;
  brevoApiUrl: string;
  emailSenderAddress?: string;
  emailSenderName: string;
  contactEmail?: string; // adresse affichée dans « Contacter l'équipe »
  alertEmail?: string; // reçoit l'alerte si la sauvegarde de la nuit manque ; absente : aucune surveillance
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
  // Un lien d'application (jobely://) ne s'ouvre pas depuis une messagerie : page web uniquement.
  const allowed = nodeEnv === 'production' ? ['https:'] : ['https:', 'http:'];
  if (!allowed.includes(new URL(v).protocol)) throw new Error(`INVITATION_URL doit être une adresse ${allowed.join(' ou ')}//.`);
  return v;
}

/** Origine du site, sans chemin : l'API y ajoute elle-même la page de retour. */
function webAppUrl(nodeEnv: string): string | undefined {
  const v = process.env.WEB_APP_URL?.trim() || undefined;
  if (!v) return undefined;
  const allowed = nodeEnv === 'production' ? ['https:'] : ['https:', 'http:'];
  if (!URL.canParse(v) || new URL(v).origin !== v || !allowed.includes(new URL(v).protocol)) {
    throw new Error(`WEB_APP_URL doit être une adresse ${allowed.join(' ou ')}// sans chemin ni « / » final.`);
  }
  return v;
}

function storeUrl(name: string): string | undefined {
  const v = process.env[name]?.trim() || undefined;
  if (v && !(URL.canParse(v) && new URL(v).protocol === 'https:')) throw new Error(`${name} doit être en https.`);
  return v;
}

function emailAddress(name: 'CONTACT_EMAIL' | 'ALERT_EMAIL'): string | undefined {
  const v = process.env[name]?.trim() || undefined;
  if (v && !/^[^\s@<>?&]+@[^\s@<>?&]+\.[^\s@<>?&]+$/.test(v)) throw new Error(`${name} invalide.`);
  return v;
}

/** La clé choisit l'environnement : argent réel en production seulement, bac à sable partout ailleurs. */
function fedapay(nodeEnv: string): AppEnv['fedapay'] {
  const production = nodeEnv === 'production';
  const secretKey = required('FEDAPAY_SECRET_KEY');
  const webhookSecret = process.env.FEDAPAY_WEBHOOK_SECRET || undefined;
  // Jamais la valeur dans le message : il part dans les journaux.
  if (!secretKey.startsWith(production ? 'sk_live' : 'sk_sandbox')) {
    throw new Error(`FEDAPAY_SECRET_KEY doit commencer par ${production ? 'sk_live en production' : 'sk_sandbox hors production'}.`);
  }
  // Facultatif en local, où FedaPay ne peut pas joindre l'API : l'application fait relire le paiement.
  if (production && !webhookSecret) throw new Error('FEDAPAY_WEBHOOK_SECRET est requis en production.');
  const apiUrl = production ? 'https://api.fedapay.com' : process.env.FEDAPAY_API_URL || 'https://sandbox-api.fedapay.com';
  return { secretKey, webhookSecret, apiUrl };
}

/** Clé de compte de service (fichier JSON de la console Firebase, en base64). Jamais son contenu dans un message d'erreur. */
function firebase(nodeEnv: string): AppEnv['firebase'] {
  const encoded = process.env.FIREBASE_SERVICE_ACCOUNT?.trim();
  if (!encoded) return undefined;
  let key: { type?: unknown; project_id?: unknown; client_email?: unknown; private_key?: unknown };
  let privateKey: KeyObject;
  try {
    key = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
    privateKey = createPrivateKey(String(key.private_key));
  } catch {
    throw new Error('FIREBASE_SERVICE_ACCOUNT illisible : attendu, le fichier JSON de la clé de compte de service encodé en base64.');
  }
  const { type, project_id: projectId, client_email: clientEmail } = key;
  if (type !== 'service_account' || typeof clientEmail !== 'string' || typeof projectId !== 'string' || !/^[a-z0-9-]+$/.test(projectId)) {
    throw new Error('FIREBASE_SERVICE_ACCOUNT n\'est pas une clé de compte de service Firebase.');
  }
  const test = nodeEnv === 'production' ? undefined : process.env.FIREBASE_API_URL; // faux serveur des tests
  return { projectId, clientEmail, privateKey, messagingUrl: test || 'https://fcm.googleapis.com', tokenUrl: test ? `${test}/token` : 'https://oauth2.googleapis.com/token' };
}

/** Les deux variables vont ensemble. Jamais le jeton dans un message d'erreur. */
function assistant(nodeEnv: string): Pick<AppEnv, 'assistant' | 'assistantDailyTotal'> {
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID?.trim();
  const token = process.env.CLOUDFLARE_AI_TOKEN?.trim();
  const assistantDailyTotal = Number(process.env.ASSISTANT_DAILY_TOTAL || 200);
  if (!Number.isInteger(assistantDailyTotal) || assistantDailyTotal < 0) throw new Error('ASSISTANT_DAILY_TOTAL doit être un nombre entier.');
  if (!accountId && !token) return { assistantDailyTotal };
  if (!accountId || !token) throw new Error('CLOUDFLARE_ACCOUNT_ID et CLOUDFLARE_AI_TOKEN vont ensemble.');
  if (!/^[0-9a-f]{32}$/.test(accountId)) throw new Error('CLOUDFLARE_ACCOUNT_ID invalide : 32 caractères (chiffres et lettres de a à f).');
  const apiUrl = (nodeEnv !== 'production' && process.env.CLOUDFLARE_API_URL) || 'https://api.cloudflare.com'; // faux serveur des tests
  return { assistant: { accountId, token, model: process.env.ASSISTANT_MODEL?.trim() || '@cf/google/gemma-4-26b-a4b-it', apiUrl }, assistantDailyTotal };
}

function payment(nodeEnv: string): Pick<AppEnv, 'paymentProvider' | 'publicApiUrl' | 'fedapay'> {
  const provider = process.env.PAYMENT_PROVIDER || 'none';
  const publicApiUrl = process.env.PUBLIC_API_URL?.replace(/\/+$/, '') || undefined;
  if (provider !== 'none' && provider !== 'test' && provider !== 'fedapay') throw new Error('PAYMENT_PROVIDER inconnu (none, test, fedapay).');
  // Un faux paiement ne doit jamais pouvoir activer un abonnement réel.
  if (provider === 'test' && nodeEnv === 'production') throw new Error('PAYMENT_PROVIDER=test est interdit en production.');
  if (provider === 'test' && !(publicApiUrl && URL.canParse(publicApiUrl))) throw new Error('PUBLIC_API_URL est requis avec PAYMENT_PROVIDER=test.');
  return { paymentProvider: provider, publicApiUrl, fedapay: provider === 'fedapay' ? fedapay(nodeEnv) : undefined };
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
    automaticTasks: nodeEnv !== 'test' && process.env.AUTOMATIC_TASKS !== 'off',
    adminEncryptionKey: process.env.ADMIN_ENCRYPTION_KEY ? parseEncryptionKey(process.env.ADMIN_ENCRYPTION_KEY, 'ADMIN_ENCRYPTION_KEY') : undefined,
    accountEncryptionKey: process.env.ACCOUNT_ENCRYPTION_KEY ? parseEncryptionKey(process.env.ACCOUNT_ENCRYPTION_KEY, 'ACCOUNT_ENCRYPTION_KEY') : undefined,
    payrollEncryptionKey: process.env.PAYROLL_ENCRYPTION_KEY ? parseEncryptionKey(process.env.PAYROLL_ENCRYPTION_KEY, 'PAYROLL_ENCRYPTION_KEY') : undefined,
    ...payment(nodeEnv),
    firebase: firebase(nodeEnv),
    ...assistant(nodeEnv),
    invitationUrl: invitationUrl(nodeEnv),
    webAppUrl: webAppUrl(nodeEnv),
    appStoreUrl: storeUrl('APP_STORE_URL'),
    playStoreUrl: storeUrl('PLAY_STORE_URL'),
    brevoApiKey: process.env.BREVO_API_KEY || undefined,
    brevoApiUrl: process.env.BREVO_API_URL || 'https://api.brevo.com',
    emailSenderAddress: process.env.EMAIL_SENDER_ADDRESS || undefined,
    emailSenderName: process.env.EMAIL_SENDER_NAME || 'Jobely',
    contactEmail: emailAddress('CONTACT_EMAIL'),
    alertEmail: emailAddress('ALERT_EMAIL'),
    corsOrigins: (process.env.CORS_ORIGINS ?? '').split(',').map((s) => s.trim()).filter(Boolean),
  };
}
