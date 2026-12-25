-- Up Migration
-- Jobly — 035 Notifications, lot 2 : sur le téléphone, application fermée.
--
-- Un téléphone est rattaché à une connexion (la famille de sessions, qui survit au renouvellement du jeton) : la déconnexion, un
-- changement de mot de passe ailleurs ou l'expiration arrêtent les envois. Ces tables ne se lisent que par les fonctions ci-dessous.

CREATE TABLE platform.push_device (
  family          uuid PRIMARY KEY,                     -- device_session.token_family
  company_id      uuid NOT NULL,
  membership_id   uuid NOT NULL,
  installation_id text NOT NULL UNIQUE CHECK (installation_id ~ '^[A-Za-z0-9_-]{10,200}$'), -- identifiant Firebase (FID)
  platform        text NOT NULL CHECK (platform IN ('android','ios')),
  locale          text NOT NULL CHECK (locale IN ('fr','en')),
  registered_at   timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (company_id, membership_id) REFERENCES platform.membership(company_id, id)
);
CREATE INDEX ON platform.push_device (membership_id);
CREATE INDEX device_session_live_family ON platform.device_session (token_family) WHERE revoked_at IS NULL;

-- À envoyer : une ligne par téléphone et par notification, effacée une fois l'envoi accepté.
CREATE TABLE platform.push_delivery (
  family          uuid NOT NULL REFERENCES platform.push_device(family) ON DELETE CASCADE,
  notification_id uuid NOT NULL REFERENCES platform.notification(id) ON DELETE CASCADE,
  created_at      timestamptz NOT NULL DEFAULT now(),
  attempts        integer NOT NULL DEFAULT 0,
  next_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (family, notification_id)
);
CREATE INDEX ON platform.push_delivery (notification_id);

ALTER TABLE platform.push_device ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform.push_device FORCE ROW LEVEL SECURITY;
ALTER TABLE platform.push_delivery ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform.push_delivery FORCE ROW LEVEL SECURITY;
REVOKE ALL ON platform.push_device, platform.push_delivery FROM jobly_app, jobly_payroll;

-- Le téléphone de la session courante. Il change de connexion si quelqu'un d'autre s'y connecte : jamais deux comptes à la fois.
CREATE FUNCTION platform.register_push_device(p_session uuid, p_installation text, p_platform text, p_locale text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS
$$
DECLARE v_family uuid;
BEGIN
  SELECT s.token_family INTO v_family FROM platform.device_session s
  WHERE s.id = p_session AND s.company_id = app.current_company() AND s.membership_id = app.current_membership_id()
    AND s.revoked_at IS NULL AND s.expires_at > now();
  IF v_family IS NULL THEN RAISE EXCEPTION 'Session inconnue' USING ERRCODE = '42501'; END IF;
  DELETE FROM platform.push_device WHERE installation_id = p_installation AND family <> v_family;
  INSERT INTO platform.push_device AS d (family, company_id, membership_id, installation_id, platform, locale)
  VALUES (v_family, app.current_company(), app.current_membership_id(), p_installation, p_platform, p_locale)
  ON CONFLICT (family) DO UPDATE SET installation_id = excluded.installation_id, platform = excluded.platform,
                                     locale = excluded.locale, registered_at = now();
END $$;

-- Nouvelle notification : à envoyer sur chaque téléphone de la personne. Une notification regroupée qui se rafraîchit
-- (mise à jour, pas insertion) ne fait pas sonner une deuxième fois.
CREATE FUNCTION platform.queue_push() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS
$$
BEGIN
  INSERT INTO platform.push_delivery (family, notification_id)
  SELECT d.family, NEW.id FROM platform.push_device d WHERE d.membership_id = NEW.membership_id;
  RETURN NULL;
END $$;
CREATE TRIGGER queue_push AFTER INSERT ON platform.notification FOR EACH ROW EXECUTE FUNCTION platform.queue_push();

-- Réserve les envois dus, un par téléphone, de 7 h à 20 h (heure de l'entreprise). Plusieurs instances peuvent appeler cette
-- fonction en même temps. Un envoi sans confirmation est retenté après 1, 2, 4… 64 minutes, pendant 24 heures.
CREATE FUNCTION platform.claim_pushes(p_limit integer)
RETURNS TABLE (o_family uuid, o_installation text, o_locale text, o_notifications uuid[], o_kinds text[])
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS
$$
BEGIN
  DELETE FROM platform.push_delivery d USING platform.notification n
  WHERE n.id = d.notification_id AND (n.read_at IS NOT NULL OR d.created_at < now() - interval '24 hours');

  RETURN QUERY
  WITH due AS (
    SELECT p.family FROM platform.push_device p
    JOIN platform.membership m ON m.id = p.membership_id AND m.status = 'active'
    JOIN platform.company c ON c.id = p.company_id AND c.status = 'active'
    WHERE EXISTS (SELECT FROM platform.push_delivery d WHERE d.family = p.family AND d.next_at <= now())
      AND EXISTS (SELECT FROM platform.device_session s WHERE s.token_family = p.family AND s.revoked_at IS NULL AND s.expires_at > now())
      AND extract(hour FROM now() AT TIME ZONE app.safe_timezone(c.default_timezone)) BETWEEN 7 AND 19
      AND billing.has_active_access(c.id)
    LIMIT p_limit FOR UPDATE OF p SKIP LOCKED),
  taken AS (
    UPDATE platform.push_delivery d
    SET attempts = d.attempts + 1, next_at = now() + interval '1 minute' * power(2, least(d.attempts, 6))
    FROM due WHERE d.family = due.family AND d.next_at <= now()
    RETURNING d.family, d.notification_id)
  SELECT p.family, p.installation_id, p.locale, array_agg(n.id ORDER BY n.created_at DESC, n.id), array_agg(n.kind ORDER BY n.created_at DESC, n.id)
  FROM taken t JOIN platform.push_device p ON p.family = t.family JOIN platform.notification n ON n.id = t.notification_id
  GROUP BY p.family;
END $$;

CREATE FUNCTION platform.finish_push(p_family uuid, p_notifications uuid[]) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public AS
$$ DELETE FROM platform.push_delivery WHERE family = p_family AND notification_id = ANY (p_notifications) $$;

-- Application désinstallée. L'identifiant est comparé : le téléphone a pu se réinscrire entre-temps.
CREATE FUNCTION platform.forget_push_device(p_family uuid, p_installation text) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public AS
$$ DELETE FROM platform.push_device WHERE family = p_family AND installation_id = p_installation $$;

CREATE OR REPLACE FUNCTION platform.purge_notifications() RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS
$$
DECLARE v_count integer;
BEGIN
  DELETE FROM platform.push_device d
  WHERE NOT EXISTS (SELECT FROM platform.device_session s WHERE s.token_family = d.family AND s.revoked_at IS NULL AND s.expires_at > now());
  DELETE FROM platform.push_delivery WHERE created_at < now() - interval '24 hours';
  DELETE FROM platform.notification
  WHERE created_at < now() - interval '1 year' OR (created_at < now() - interval '90 days' AND read_at < now() - interval '90 days');
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END $$;

REVOKE ALL ON FUNCTION platform.register_push_device(uuid, text, text, text), platform.queue_push(), platform.claim_pushes(integer),
  platform.finish_push(uuid, uuid[]), platform.forget_push_device(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION platform.register_push_device(uuid, text, text, text) TO jobly_app;
GRANT EXECUTE ON FUNCTION platform.claim_pushes(integer), platform.finish_push(uuid, uuid[]), platform.forget_push_device(uuid, text) TO jobly_scheduler;
