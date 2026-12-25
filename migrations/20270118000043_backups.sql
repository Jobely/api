-- Up Migration
-- Jobly — 043 Sauvegarde indépendante : rôle de lecture, trace de chaque copie et alerte si une copie manque.

-- Lit toutes les entreprises, donc contourne la RLS : une sauvegarde partielle serait inutilisable. Réservé au service de
-- sauvegarde (dossier backup/) ; l'API ne peut pas prendre ce rôle. Créé sans mot de passe (connexion impossible) :
-- scripts/set-api-role-password.js le pose depuis BACKUP_DB_PASSWORD.
DO $do$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'jobly_backup') THEN
    CREATE ROLE jobly_backup LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION BYPASSRLS CONNECTION LIMIT 3;
  END IF;
END $do$;
GRANT pg_read_all_data TO jobly_backup;
ALTER ROLE jobly_backup SET default_transaction_read_only = on;

CREATE TABLE platform.backup_run (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  finished_at timestamptz NOT NULL DEFAULT now(),
  object_name text NOT NULL CHECK (length(object_name) <= 200),
  size_bytes  bigint NOT NULL CHECK (size_bytes > 0)
);
CREATE INDEX ON platform.backup_run (finished_at DESC);
CREATE TABLE platform.backup_alert (
  only_row boolean PRIMARY KEY DEFAULT true CHECK (only_row),
  sent_at  timestamptz NOT NULL
);
ALTER TABLE platform.backup_run ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform.backup_run FORCE ROW LEVEL SECURITY;
ALTER TABLE platform.backup_alert ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform.backup_alert FORCE ROW LEVEL SECURITY;
REVOKE ALL ON platform.backup_run, platform.backup_alert FROM PUBLIC, jobly_app, jobly_payroll;

-- Appelée après l'envoi et le contrôle de la copie : une ligne est une copie réellement arrivée.
CREATE FUNCTION platform.record_backup(p_object text, p_size bigint) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public AS
$$
  DELETE FROM platform.backup_run WHERE finished_at < now() - interval '1 year';
  INSERT INTO platform.backup_run (object_name, size_bytes) VALUES (p_object, p_size);
$$;

-- Une ligne si aucune copie n'est arrivée depuis 26 heures (une par nuit, plus une marge) et que l'alerte n'est pas partie
-- depuis 24 heures. o_last_at NULL : aucune copie, jamais.
CREATE FUNCTION platform.missing_backup() RETURNS TABLE (o_last_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS
$$
  SELECT b.last_at FROM (SELECT max(finished_at) AS last_at FROM platform.backup_run) b
  WHERE COALESCE(b.last_at < now() - interval '26 hours', true)
    AND NOT EXISTS (SELECT 1 FROM platform.backup_alert WHERE sent_at > now() - interval '24 hours')
$$;

CREATE FUNCTION platform.backup_alert_sent() RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public AS
$$ INSERT INTO platform.backup_alert (sent_at) VALUES (now()) ON CONFLICT (only_row) DO UPDATE SET sent_at = now() $$;

REVOKE ALL ON FUNCTION platform.record_backup(text, bigint), platform.missing_backup(), platform.backup_alert_sent() FROM PUBLIC;
GRANT USAGE ON SCHEMA platform TO jobly_backup;
GRANT EXECUTE ON FUNCTION platform.record_backup(text, bigint) TO jobly_backup;
GRANT EXECUTE ON FUNCTION platform.missing_backup(), platform.backup_alert_sent() TO jobly_scheduler;
