-- Up Migration
-- =====================================================================
-- Jobly — 001 Foundation
-- Extensions, rôles de base de données, schémas (1 schéma = 1 module),
-- fonctions de contexte de requête et garde-fous génériques.
-- Cible : PostgreSQL 16+
-- =====================================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;    -- gen_random_uuid(), digest()
CREATE EXTENSION IF NOT EXISTS citext;      -- e-mails insensibles à la casse
CREATE EXTENSION IF NOT EXISTS btree_gist;  -- contraintes d'exclusion (périodes)

-- ---------------------------------------------------------------------
-- Rôles. Les mots de passe / LOGIN sont gérés par l'infrastructure.
--  jobly_app            : rôle de l'API (sans BYPASSRLS, non propriétaire)
--  jobly_payroll        : rôle activé (SET LOCAL ROLE) par le seul module Paie
--  jobly_platform_admin : console d'administration globale (catalogue, support)
-- ---------------------------------------------------------------------
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'jobly_app') THEN
    CREATE ROLE jobly_app NOLOGIN NOBYPASSRLS;
  END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'jobly_payroll') THEN
    CREATE ROLE jobly_payroll NOLOGIN NOBYPASSRLS;
  END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'jobly_platform_admin') THEN
    CREATE ROLE jobly_platform_admin NOLOGIN NOBYPASSRLS;
  END IF;
END $$;

-- Le module Paie n'est utilisable qu'après SET LOCAL ROLE jobly_payroll
-- (pas d'héritage automatique des privilèges).
GRANT jobly_payroll TO jobly_app WITH INHERIT FALSE, SET TRUE;

CREATE SCHEMA IF NOT EXISTS app;       -- fonctions transverses
CREATE SCHEMA IF NOT EXISTS platform;  -- entreprises, comptes, sessions, fichiers
CREATE SCHEMA IF NOT EXISTS hr;        -- collaborateurs
CREATE SCHEMA IF NOT EXISTS org;       -- organisation et hiérarchie
CREATE SCHEMA IF NOT EXISTS iam;       -- rôles et permissions
CREATE SCHEMA IF NOT EXISTS worktime;  -- temps de travail
CREATE SCHEMA IF NOT EXISTS absence;   -- congés et absences
CREATE SCHEMA IF NOT EXISTS payroll;   -- rémunération, estimations, suivi des paiements
CREATE SCHEMA IF NOT EXISTS billing;   -- abonnements et entitlements
CREATE SCHEMA IF NOT EXISTS audit;     -- journal d'audit

-- ---------------------------------------------------------------------
-- Contexte de requête : l'API exécute, au début de CHAQUE transaction :
--   SELECT set_config('app.current_company',    '<uuid>', true);
--   SELECT set_config('app.current_user',       '<uuid>', true);
--   SELECT set_config('app.current_membership', '<uuid>', true);
-- Ces valeurs viennent du jeton vérifié, jamais d'un paramètre client.
-- ---------------------------------------------------------------------
CREATE FUNCTION app.current_company() RETURNS uuid
LANGUAGE sql STABLE AS
$$ SELECT NULLIF(current_setting('app.current_company', true), '')::uuid $$;

CREATE FUNCTION app.current_user_id() RETURNS uuid
LANGUAGE sql STABLE AS
$$ SELECT NULLIF(current_setting('app.current_user', true), '')::uuid $$;

CREATE FUNCTION app.current_membership_id() RETURNS uuid
LANGUAGE sql STABLE AS
$$ SELECT NULLIF(current_setting('app.current_membership', true), '')::uuid $$;

-- Drapeau réservé au module d'authentification (recherche d'un compte par e-mail
-- avant que l'utilisateur soit connu).
CREATE FUNCTION app.auth_flow() RETURNS boolean
LANGUAGE sql STABLE AS
$$ SELECT COALESCE(current_setting('app.auth_flow', true), '') = 'on' $$;

CREATE FUNCTION app.set_updated_at() RETURNS trigger
LANGUAGE plpgsql AS
$$ BEGIN NEW.updated_at := now(); RETURN NEW; END $$;

-- Tables en ajout seul : toute modification ou suppression est refusée.
CREATE FUNCTION app.forbid_mutation() RETURNS trigger
LANGUAGE plpgsql AS
$$
BEGIN
  RAISE EXCEPTION 'La table % est en ajout seul (append-only)', TG_TABLE_NAME
    USING ERRCODE = 'JB900';
END $$;

CREATE PROCEDURE app.make_append_only(p_table regclass)
LANGUAGE plpgsql AS
$$
BEGIN
  EXECUTE format(
    'CREATE TRIGGER append_only_rows BEFORE UPDATE OR DELETE ON %s
       FOR EACH ROW EXECUTE FUNCTION app.forbid_mutation()', p_table);
  EXECUTE format(
    'CREATE TRIGGER append_only_truncate BEFORE TRUNCATE ON %s
       FOR EACH STATEMENT EXECUTE FUNCTION app.forbid_mutation()', p_table);
END $$;
