-- Up Migration
-- =====================================================================
-- Jobly — 002 Platform : entreprises, comptes, appartenances, sessions
-- Convention : toute table métier porte company_id ; les clés étrangères
-- vers une table métier sont COMPOSITES (company_id, id) afin qu'une ligne
-- ne puisse jamais référencer une donnée d'une autre entreprise.
-- Statuts : texte + CHECK, en snake_case.
-- =====================================================================

CREATE TABLE platform.company (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  legal_name       text NOT NULL,
  display_name     text NOT NULL,
  country_code     char(2) NOT NULL,
  default_timezone text NOT NULL DEFAULT 'UTC',
  default_currency char(3) NOT NULL,
  status           text NOT NULL DEFAULT 'active'
                   CHECK (status IN ('active','suspended','closing','closed')),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  closed_at        timestamptz
);

-- Paramètres par entreprise (ex. 'payroll.four_eyes' = true).
CREATE TABLE platform.company_setting (
  company_id uuid NOT NULL REFERENCES platform.company(id),
  key        text NOT NULL,
  value      jsonb NOT NULL,
  updated_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, key)
);

CREATE TABLE platform.establishment (
  company_id   uuid NOT NULL REFERENCES platform.company(id),
  id           uuid NOT NULL DEFAULT gen_random_uuid(),
  name         text NOT NULL,
  country_code char(2) NOT NULL,
  timezone     text NOT NULL,                 -- fuseau de référence du temps de travail
  address      jsonb,
  archived_at  timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (id),
  UNIQUE (company_id, id)
);

-- Identité globale : une personne peut appartenir à plusieurs entreprises.
CREATE TABLE platform.user_account (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email              citext NOT NULL UNIQUE,
  email_verified_at  timestamptz,
  password_hash      text,                    -- Argon2id ; NULL si SSO
  status             text NOT NULL DEFAULT 'active'
                     CHECK (status IN ('pending','active','locked','disabled')),
  locale             text NOT NULL DEFAULT 'fr',
  failed_login_count integer NOT NULL DEFAULT 0,
  locked_until       timestamptz,
  last_login_at      timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE platform.mfa_factor (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      uuid NOT NULL REFERENCES platform.user_account(id),
  factor_type  text NOT NULL CHECK (factor_type IN ('totp','webauthn','recovery_codes')),
  secret_enc   bytea NOT NULL,                -- chiffré au niveau applicatif
  confirmed_at timestamptz,
  last_used_at timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now()
);

-- Appartenance d'une personne à une entreprise.
CREATE TABLE platform.membership (
  company_id     uuid NOT NULL REFERENCES platform.company(id),
  id             uuid NOT NULL DEFAULT gen_random_uuid(),
  user_id        uuid NOT NULL REFERENCES platform.user_account(id),
  status         text NOT NULL DEFAULT 'invited'
                 CHECK (status IN ('invited','active','suspended','left')),
  activated_at   timestamptz,
  deactivated_at timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (id),
  UNIQUE (company_id, id),
  UNIQUE (company_id, user_id)
);

CREATE TABLE platform.device_session (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id            uuid NOT NULL REFERENCES platform.user_account(id),
  company_id         uuid REFERENCES platform.company(id),
  membership_id      uuid,
  token_family       uuid NOT NULL DEFAULT gen_random_uuid(), -- détection de réutilisation du refresh
  refresh_token_hash bytea NOT NULL UNIQUE,
  device_label       text,
  user_agent         text,
  ip_address         inet,
  mfa_verified_at    timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  last_seen_at       timestamptz NOT NULL DEFAULT now(),
  expires_at         timestamptz NOT NULL,
  revoked_at         timestamptz,
  revoked_reason     text,
  FOREIGN KEY (company_id, membership_id) REFERENCES platform.membership(company_id, id)
);
CREATE INDEX ON platform.device_session (user_id) WHERE revoked_at IS NULL;

CREATE TABLE platform.file_object (
  company_id                 uuid NOT NULL REFERENCES platform.company(id),
  id                         uuid NOT NULL DEFAULT gen_random_uuid(),
  storage_key                text NOT NULL UNIQUE,
  purpose                    text NOT NULL,   -- 'employee_document','pay_document','invoice_pdf',…
  mime_type                  text NOT NULL,
  size_bytes                 bigint NOT NULL CHECK (size_bytes >= 0),
  sha256                     bytea,
  scan_status                text NOT NULL DEFAULT 'pending'
                             CHECK (scan_status IN ('pending','clean','infected')),
  uploaded_by_membership_id  uuid,
  created_at                 timestamptz NOT NULL DEFAULT now(),
  deleted_at                 timestamptz,
  PRIMARY KEY (id),
  UNIQUE (company_id, id),
  FOREIGN KEY (company_id, uploaded_by_membership_id) REFERENCES platform.membership(company_id, id)
);

-- Notifications : le contenu ne doit jamais porter de montant (voir CHECK).
CREATE TABLE platform.notification (
  company_id    uuid NOT NULL REFERENCES platform.company(id),
  id            uuid NOT NULL DEFAULT gen_random_uuid(),
  membership_id uuid NOT NULL,
  kind          text NOT NULL,
  payload       jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at    timestamptz NOT NULL DEFAULT now(),
  read_at       timestamptz,
  PRIMARY KEY (id),
  UNIQUE (company_id, id),
  FOREIGN KEY (company_id, membership_id) REFERENCES platform.membership(company_id, id),
  CHECK (NOT (payload ?| ARRAY['amount','amount_minor','salary','rate','iban']))
);
CREATE INDEX ON platform.notification (company_id, membership_id, created_at DESC);

-- RGPD
CREATE TABLE platform.consent_record (
  company_id uuid NOT NULL REFERENCES platform.company(id),
  id         uuid NOT NULL DEFAULT gen_random_uuid(),
  user_id    uuid NOT NULL REFERENCES platform.user_account(id),
  purpose    text NOT NULL,
  granted    boolean NOT NULL,
  version    text,
  recorded_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (id),
  UNIQUE (company_id, id)
);

CREATE TABLE platform.data_request (
  company_id      uuid NOT NULL REFERENCES platform.company(id),
  id              uuid NOT NULL DEFAULT gen_random_uuid(),
  subject_user_id uuid NOT NULL REFERENCES platform.user_account(id),
  request_type    text NOT NULL CHECK (request_type IN
                  ('access','rectification','erasure','portability','restriction','objection')),
  status          text NOT NULL DEFAULT 'received'
                  CHECK (status IN ('received','in_progress','fulfilled','rejected')),
  received_at     timestamptz NOT NULL DEFAULT now(),
  due_at          timestamptz NOT NULL DEFAULT now() + interval '30 days',
  handled_by_membership_id uuid,
  closed_at       timestamptz,
  notes           text,
  PRIMARY KEY (id),
  UNIQUE (company_id, id),
  FOREIGN KEY (company_id, handled_by_membership_id) REFERENCES platform.membership(company_id, id)
);

-- Assistant IA : l'historique n'est jamais une source de permissions.
CREATE TABLE platform.ai_conversation (
  company_id    uuid NOT NULL REFERENCES platform.company(id),
  id            uuid NOT NULL DEFAULT gen_random_uuid(),
  membership_id uuid NOT NULL,
  title         text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (id),
  UNIQUE (company_id, id),
  FOREIGN KEY (company_id, membership_id) REFERENCES platform.membership(company_id, id)
);

CREATE TABLE platform.ai_message (
  company_id      uuid NOT NULL REFERENCES platform.company(id),
  id              uuid NOT NULL DEFAULT gen_random_uuid(),
  conversation_id uuid NOT NULL,
  role            text NOT NULL CHECK (role IN ('user','assistant','tool')),
  content         text NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (id),
  FOREIGN KEY (company_id, conversation_id) REFERENCES platform.ai_conversation(company_id, id)
);

-- Recherche des entreprises d'un utilisateur à la connexion (avant choix du tenant).
CREATE FUNCTION platform.list_user_companies(p_user uuid)
RETURNS TABLE (company_id uuid, membership_id uuid, display_name text)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, platform AS
$$
  SELECT m.company_id, m.id, c.display_name
  FROM platform.membership m
  JOIN platform.company c ON c.id = m.company_id
  WHERE m.user_id = p_user AND m.status = 'active' AND c.status = 'active'
$$;
