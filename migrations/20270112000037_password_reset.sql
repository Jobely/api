-- Up Migration
-- Jobly — 037 Mot de passe oublié : code à 6 chiffres envoyé par e-mail, puis jeton à usage unique.
--
-- Une ligne par demande, même si l'adresse n'a pas de compte (user_id NULL) : les limites et les réponses sont
-- alors identiques, et rien ne révèle qui a un compte. L'adresse, le code et le jeton ne sont gardés que hachés.

CREATE TABLE platform.password_reset (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  address_hash     bytea NOT NULL,                       -- HMAC de l'adresse saisie
  user_id          uuid REFERENCES platform.user_account(id),
  code_hash        bytea NOT NULL,                       -- HMAC : un code à 6 chiffres se retrouverait sans la clé
  attempts         smallint NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 5),
  created_at       timestamptz NOT NULL DEFAULT now(),
  expires_at       timestamptz NOT NULL DEFAULT now() + interval '15 minutes',
  token_hash       bytea UNIQUE,                         -- posé quand le code a été vérifié
  token_expires_at timestamptz,
  used_at          timestamptz,
  CHECK ((token_hash IS NULL) = (token_expires_at IS NULL)),
  CHECK (token_hash IS NULL OR user_id IS NOT NULL)
);
CREATE INDEX ON platform.password_reset (address_hash, created_at DESC);
CREATE INDEX ON platform.password_reset (created_at);
CREATE INDEX ON platform.password_reset (user_id) WHERE used_at IS NULL;

ALTER TABLE platform.password_reset ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform.password_reset FORCE ROW LEVEL SECURITY;
-- Aucune politique ni aucun droit : tout passe par les fonctions ci-dessous.
REVOKE ALL ON platform.password_reset FROM PUBLIC, jobly_app, jobly_payroll;

-- Enregistre une demande. o_limited : trop de demandes pour cette adresse (5 par heure, 10 par jour).
-- o_email : à qui écrire ; NULL si l'adresse n'a pas de compte actif, ce que l'API ne dit jamais.
CREATE FUNCTION platform.request_password_reset(p_address bytea, p_email text, p_code bytea)
RETURNS TABLE (o_limited boolean, o_email text, o_first_name text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS
$$
DECLARE v_user uuid; v_hour integer; v_day integer;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(encode(p_address, 'hex'), 37));
  DELETE FROM platform.password_reset r WHERE r.created_at < now() - interval '1 day';
  SELECT count(*) FILTER (WHERE r.created_at > now() - interval '1 hour'), count(*) INTO v_hour, v_day
    FROM platform.password_reset r WHERE r.address_hash = p_address;
  IF v_hour >= 5 OR v_day >= 10 THEN
    RETURN QUERY SELECT true, NULL::text, NULL::text;
    RETURN;
  END IF;

  SELECT u.id, u.email::text INTO v_user, o_email FROM platform.user_account u WHERE u.email = p_email::citext AND u.status = 'active';
  INSERT INTO platform.password_reset (address_hash, user_id, code_hash) VALUES (p_address, v_user, p_code);
  SELECT e.first_name INTO o_first_name
    FROM platform.membership m JOIN hr.employee e ON e.membership_id = m.id AND e.company_id = m.company_id
   WHERE m.user_id = v_user AND m.status = 'active' ORDER BY m.created_at LIMIT 1;
  o_limited := false;
  RETURN NEXT;
END $$;

-- 'ok' : le jeton est posé. 'invalid' : code faux. 'expired' : il faut un nouveau code (délai, 5 essais, déjà servi, aucune demande).
-- Seul le dernier code demandé compte.
CREATE FUNCTION platform.check_password_reset(p_address bytea, p_code bytea, p_token bytea) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS
$$
DECLARE r platform.password_reset%ROWTYPE;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(encode(p_address, 'hex'), 37));
  SELECT * INTO r FROM platform.password_reset x WHERE x.address_hash = p_address ORDER BY x.created_at DESC LIMIT 1;
  IF r.id IS NULL OR r.expires_at <= now() OR r.attempts >= 5 OR r.token_hash IS NOT NULL OR r.used_at IS NOT NULL THEN
    RETURN 'expired';
  END IF;
  IF r.user_id IS NULL OR r.code_hash <> p_code THEN
    UPDATE platform.password_reset SET attempts = attempts + 1 WHERE id = r.id;
    RETURN CASE WHEN r.attempts >= 4 THEN 'expired' ELSE 'invalid' END;
  END IF;
  UPDATE platform.password_reset SET token_hash = p_token, token_expires_at = now() + interval '15 minutes' WHERE id = r.id;
  RETURN 'ok';
END $$;

-- Demande vérifiée et encore valable. o_temporary_hash : mot de passe provisoire en cours, qui ne peut pas être gardé.
CREATE FUNCTION platform.find_password_reset(p_token bytea) RETURNS TABLE (o_temporary_hash text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS
$$
  SELECT CASE WHEN u.temporary_password_expires_at IS NOT NULL THEN u.password_hash END
  FROM platform.password_reset r JOIN platform.user_account u ON u.id = r.user_id AND u.status = 'active'
  WHERE r.token_hash = p_token AND r.token_expires_at > now() AND r.used_at IS NULL
$$;

-- Remplace le mot de passe, déverrouille le compte et ferme toutes ses sessions, dans toutes ses entreprises.
-- Avoir reçu le code prouve que l'adresse est la sienne. Aucune ligne : jeton inconnu, expiré ou déjà servi.
CREATE FUNCTION platform.complete_password_reset(p_token bytea, p_password_hash text, p_ip inet, p_user_agent text)
RETURNS TABLE (o_email text, o_first_name text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS
$$
DECLARE v_user uuid;
BEGIN
  IF COALESCE(p_password_hash, '') NOT LIKE '$argon2id$%' THEN RAISE EXCEPTION 'Mot de passe non haché'; END IF;
  UPDATE platform.password_reset r SET used_at = now()
   WHERE r.token_hash = p_token AND r.token_expires_at > now() AND r.used_at IS NULL RETURNING r.user_id INTO v_user;
  UPDATE platform.user_account u
     SET password_hash = p_password_hash, temporary_password_expires_at = NULL, failed_login_count = 0, locked_until = NULL,
         email_verified_at = COALESCE(u.email_verified_at, now()), updated_at = now()
   WHERE u.id = v_user AND u.status = 'active' RETURNING u.email::text INTO o_email;
  IF o_email IS NULL THEN RETURN; END IF;

  UPDATE platform.password_reset r SET used_at = now() WHERE r.user_id = v_user AND r.used_at IS NULL;
  UPDATE platform.device_session s SET revoked_at = now(), revoked_reason = 'password_reset' WHERE s.user_id = v_user AND s.revoked_at IS NULL;
  INSERT INTO audit.audit_log (company_id, actor_user_id, actor_membership_id, action, resource_type, resource_id, ip_address, user_agent)
  SELECT m.company_id, v_user, m.id, 'account.credentials_reset', 'user_account', v_user, p_ip, left(p_user_agent, 300)
    FROM platform.membership m WHERE m.user_id = v_user AND m.status = 'active' ORDER BY m.company_id;
  SELECT e.first_name INTO o_first_name
    FROM platform.membership m JOIN hr.employee e ON e.membership_id = m.id AND e.company_id = m.company_id
   WHERE m.user_id = v_user AND m.status = 'active' ORDER BY m.created_at LIMIT 1;
  RETURN NEXT;
END $$;

REVOKE ALL ON FUNCTION platform.request_password_reset(bytea, text, bytea), platform.check_password_reset(bytea, bytea, bytea),
  platform.find_password_reset(bytea), platform.complete_password_reset(bytea, text, inet, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION platform.request_password_reset(bytea, text, bytea), platform.check_password_reset(bytea, bytea, bytea),
  platform.find_password_reset(bytea), platform.complete_password_reset(bytea, text, inet, text) TO jobly_app;
