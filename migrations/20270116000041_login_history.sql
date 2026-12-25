-- Up Migration
-- Jobly — 041 Connexions : historique de chacun (12 mois) et alerte à chaque nouvelle connexion.
--
-- Hors du journal d'audit, qui ne s'efface jamais : une adresse IP est une donnée personnelle. Chacun ne voit que les siennes.

CREATE TABLE platform.login_event (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id      uuid NOT NULL REFERENCES platform.user_account(id),
  occurred_at  timestamptz NOT NULL DEFAULT now(),
  kind         text NOT NULL CHECK (kind IN ('login','password_failed','code_failed')),
  company_id   uuid REFERENCES platform.company(id),                                  -- NULL : échec, avant le choix de l'entreprise
  ip_address   inet,
  device_label text,
  user_agent   text
);
CREATE INDEX ON platform.login_event (user_id, id DESC);
CREATE INDEX ON platform.login_event (occurred_at);
ALTER TABLE platform.login_event ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform.login_event FORCE ROW LEVEL SECURITY;
CREATE POLICY own_logins ON platform.login_event FOR SELECT USING (user_id = app.current_user_id());
REVOKE ALL ON platform.login_event FROM PUBLIC, jobly_app, jobly_payroll;
GRANT SELECT ON platform.login_event TO jobly_app;

-- p_family : la connexion qui vient de s'ouvrir. La toute première n'alerte personne ; les suivantes, dans toutes ses entreprises.
-- Aucun regroupement : chaque connexion doit sonner sur les téléphones déjà connectés.
CREATE FUNCTION platform.record_login(p_user uuid, p_kind text, p_company uuid, p_family uuid, p_ip inet, p_label text, p_agent text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS
$$
BEGIN
  INSERT INTO platform.login_event (user_id, kind, company_id, ip_address, device_label, user_agent)
  VALUES (p_user, p_kind, p_company, p_ip, left(p_label, 100), left(p_agent, 300));
  IF p_kind = 'login' AND EXISTS (SELECT 1 FROM platform.device_session s WHERE s.user_id = p_user AND s.token_family <> p_family) THEN
    PERFORM platform.add_notifications(m.company_id, NULL, ARRAY[m.id], 'security.new_login', NULL, NULL, '{}', NULL)
      FROM platform.membership m WHERE m.user_id = p_user AND m.status = 'active';
  END IF;
END $$;
REVOKE ALL ON FUNCTION platform.record_login(uuid, text, uuid, uuid, inet, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION platform.record_login(uuid, text, uuid, uuid, inet, text, text) TO jobly_app;

-- Nettoyage quotidien : aussi les connexions et les sessions terminées de plus de 12 mois.
CREATE OR REPLACE FUNCTION platform.purge_notifications() RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS
$$
DECLARE v_count integer;
BEGIN
  DELETE FROM platform.push_device d
  WHERE NOT EXISTS (SELECT FROM platform.device_session s WHERE s.token_family = d.family AND s.revoked_at IS NULL AND s.expires_at > now());
  DELETE FROM platform.push_delivery WHERE created_at < now() - interval '24 hours';
  DELETE FROM platform.login_event WHERE occurred_at < now() - interval '12 months';
  DELETE FROM platform.device_session WHERE created_at < now() - interval '12 months' AND expires_at < now();
  DELETE FROM platform.notification
  WHERE created_at < now() - interval '1 year' OR (created_at < now() - interval '90 days' AND read_at < now() - interval '90 days');
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END $$;
