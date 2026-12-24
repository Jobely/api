-- Up Migration
-- Jobly — 017 Espace admin de la plateforme, régions tarifaires et réglages commerciaux.
-- Formules, limites, régions, prix, durée d'essai et délai de grâce sont des DONNÉES.

-- ---------------------------------------------------------------------
-- Administrateurs de la plateforme : séparés des comptes clients (platform.user_account).
-- Aucun accès pour jobly_app. La création passe par scripts/create-admin.js (propriétaire
-- de la base) : même l'API ne peut pas créer d'administrateur.
-- ---------------------------------------------------------------------
CREATE TABLE platform.admin_account (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email              citext NOT NULL UNIQUE,
  password_hash      text NOT NULL,            -- Argon2id
  totp_secret_enc    bytea NOT NULL,           -- AES-256-GCM, clé ADMIN_ENCRYPTION_KEY
  last_totp_step     bigint NOT NULL DEFAULT 0, -- un code ne sert qu'une fois
  status             text NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled')),
  failed_login_count integer NOT NULL DEFAULT 0,
  locked_until       timestamptz,
  last_login_at      timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE platform.admin_session (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  admin_id   uuid NOT NULL REFERENCES platform.admin_account(id),
  token_hash bytea NOT NULL UNIQUE,
  ip_address inet,
  user_agent text,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz
);
CREATE INDEX ON platform.admin_session (admin_id) WHERE revoked_at IS NULL;

GRANT SELECT ON platform.admin_account, platform.admin_session TO jobly_platform_admin;
GRANT UPDATE (failed_login_count, locked_until, last_login_at, last_totp_step) ON platform.admin_account TO jobly_platform_admin;
GRANT INSERT, UPDATE (revoked_at) ON platform.admin_session TO jobly_platform_admin;

-- L'API doit basculer explicitement de rôle (comme pour la paie), jamais par héritage.
GRANT jobly_platform_admin TO jobly_api WITH INHERIT FALSE, SET TRUE;

-- ---------------------------------------------------------------------
-- Devises (ISO 4217). minor_digits : le franc CFA n'a pas de centimes, l'euro en a deux.
-- Les montants (amount_minor) sont toujours en plus petite unité de la devise.
-- ---------------------------------------------------------------------
CREATE TABLE billing.currency (
  code         char(3) PRIMARY KEY CHECK (code ~ '^[A-Z]{3}$'),
  name         text NOT NULL,
  minor_digits smallint NOT NULL CHECK (minor_digits BETWEEN 0 AND 3)
);
INSERT INTO billing.currency (code, name, minor_digits) VALUES
 ('XOF','Franc CFA (BCEAO)',0),('XAF','Franc CFA (BEAC)',0),('GNF','Franc guinéen',0),
 ('RWF','Franc rwandais',0),('EUR','Euro',2),('USD','Dollar américain',2),('GBP','Livre sterling',2),
 ('CHF','Franc suisse',2),('CAD','Dollar canadien',2),('MAD','Dirham marocain',2),
 ('DZD','Dinar algérien',2),('TND','Dinar tunisien',3),('EGP','Livre égyptienne',2),
 ('NGN','Naira nigérian',2),('GHS','Cedi ghanéen',2),('KES','Shilling kényan',2),
 ('CDF','Franc congolais',2),('ZAR','Rand sud-africain',2);

-- ---------------------------------------------------------------------
-- Régions tarifaires : un groupe de pays, une devise, ses propres prix.
-- ---------------------------------------------------------------------
CREATE TABLE billing.price_region (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code       text NOT NULL UNIQUE CHECK (code ~ '^[a-z0-9_-]{2,40}$'),
  name       text NOT NULL,
  currency   char(3) NOT NULL REFERENCES billing.currency(code),
  is_active  boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, currency)
);
-- Un pays appartient à une seule région : le prix d'une entreprise n'est jamais ambigu.
CREATE TABLE billing.price_region_country (
  country_code char(2) PRIMARY KEY CHECK (country_code ~ '^[A-Z]{2}$'),
  region_id    uuid NOT NULL REFERENCES billing.price_region(id)
);
CREATE INDEX ON billing.price_region_country (region_id);

INSERT INTO billing.price_region (code, name, currency) VALUES ('uemoa','UEMOA','XOF');
INSERT INTO billing.price_region_country (country_code, region_id)
SELECT c, r.id FROM billing.price_region r,
  unnest(ARRAY['BJ','BF','CI','GW','ML','NE','SN','TG']) c WHERE r.code = 'uemoa';

-- Un prix appartient à une région, dans la devise de celle-ci (clé étrangère composite).
-- Un prix n'est jamais modifié : on le désactive et on en crée un autre (historique).
DROP INDEX billing.plan_price_unique;
ALTER TABLE billing.plan_price DROP COLUMN country_code;
ALTER TABLE billing.plan_price ADD COLUMN region_id uuid NOT NULL;
ALTER TABLE billing.plan_price ADD CONSTRAINT plan_price_region_currency_fkey
  FOREIGN KEY (region_id, currency) REFERENCES billing.price_region(id, currency);
ALTER TABLE billing.plan_price ADD COLUMN deactivated_at timestamptz;
CREATE UNIQUE INDEX plan_price_unique ON billing.plan_price (plan_id, region_id, billing_interval) WHERE is_active;

-- ---------------------------------------------------------------------
-- Réglages commerciaux (une seule ligne).
-- ---------------------------------------------------------------------
CREATE TABLE billing.settings (
  singleton         boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  trial_plan_id     uuid NOT NULL REFERENCES billing.plan(id),
  trial_days        integer NOT NULL DEFAULT 14 CHECK (trial_days BETWEEN 1 AND 365),
  grace_days        integer NOT NULL DEFAULT 7 CHECK (grace_days BETWEEN 0 AND 60),
  -- Région des pays non répertoriés ; NULL = abonnement indisponible dans ces pays.
  default_region_id uuid REFERENCES billing.price_region(id),
  updated_at        timestamptz NOT NULL DEFAULT now()
);
INSERT INTO billing.settings (trial_plan_id) SELECT id FROM billing.plan WHERE code = 'starter';

CREATE TRIGGER set_updated_at BEFORE UPDATE ON billing.price_region
  FOR EACH ROW EXECUTE FUNCTION app.set_updated_at();
CREATE TRIGGER set_updated_at BEFORE UPDATE ON billing.settings
  FOR EACH ROW EXECUTE FUNCTION app.set_updated_at();

GRANT SELECT ON billing.currency, billing.price_region, billing.price_region_country, billing.settings TO jobly_app;
GRANT SELECT ON billing.currency TO jobly_platform_admin;
GRANT SELECT, INSERT, UPDATE ON billing.price_region TO jobly_platform_admin;
GRANT SELECT, INSERT, DELETE ON billing.price_region_country TO jobly_platform_admin;
GRANT SELECT, UPDATE ON billing.settings TO jobly_platform_admin;
GRANT DELETE ON billing.plan_entitlement TO jobly_platform_admin;

-- ---------------------------------------------------------------------
-- Audit des actions d'administration : événements « plateforme » (company_id NULL).
-- ---------------------------------------------------------------------
GRANT USAGE ON SCHEMA audit TO jobly_platform_admin;
GRANT SELECT, INSERT ON audit.audit_log TO jobly_platform_admin;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA audit TO jobly_platform_admin;
CREATE POLICY audit_platform_read ON audit.audit_log FOR SELECT TO jobly_platform_admin
  USING (company_id IS NULL);
CREATE POLICY audit_platform_insert ON audit.audit_log FOR INSERT TO jobly_platform_admin
  WITH CHECK (company_id IS NULL);
