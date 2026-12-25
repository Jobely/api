-- Up Migration
-- Jobly — 038 Vérification de l'adresse e-mail, et correction d'une adresse mal saisie.
--
-- Un code est envoyé à l'adresse à prouver : celle du compte, ou celle qui doit la remplacer. Rien ne change dans le
-- compte tant que le code n'est pas revenu. Tant que l'adresse n'est pas vérifiée, l'API refuse seulement d'envoyer
-- des invitations par e-mail (le partage du lien reste possible).

CREATE TABLE platform.email_verification (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid NOT NULL REFERENCES platform.user_account(id),
  email      citext NOT NULL,                        -- adresse à prouver ; effacée avec la ligne, après un jour au plus tard
  code_hash  bytea NOT NULL,                         -- HMAC, comme platform.password_reset
  attempts   smallint NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 5),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT now() + interval '15 minutes'
);
CREATE INDEX ON platform.email_verification (user_id, created_at DESC);
CREATE INDEX ON platform.email_verification (email);
CREATE INDEX ON platform.email_verification (created_at);

ALTER TABLE platform.email_verification ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform.email_verification FORCE ROW LEVEL SECURITY;
REVOKE ALL ON platform.email_verification FROM PUBLIC, jobly_app, jobly_payroll;

-- Prépare un code pour l'utilisateur courant. p_email NULL : son adresse actuelle.
-- 'ok', 'limited' (5 par heure, 10 par jour, par personne et par adresse), 'verified' (déjà fait), 'taken' (autre compte).
CREATE FUNCTION platform.request_email_code(p_email text, p_code bytea)
RETURNS TABLE (o_result text, o_id uuid, o_email text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS
$$
DECLARE v_user platform.user_account%ROWTYPE; v_hour integer; v_day integer; v_target citext;
BEGIN
  SELECT * INTO v_user FROM platform.user_account u WHERE u.id = app.current_user_id() AND u.status = 'active' FOR UPDATE;
  IF v_user.id IS NULL THEN RAISE EXCEPTION 'Utilisateur absent'; END IF;
  v_target := COALESCE(p_email::citext, v_user.email);
  o_email := v_target::text;
  DELETE FROM platform.email_verification v WHERE v.created_at < now() - interval '1 day';
  SELECT count(*) FILTER (WHERE v.created_at > now() - interval '1 hour'), count(*) INTO v_hour, v_day
    FROM platform.email_verification v WHERE v.user_id = v_user.id OR v.email = v_target;

  o_result := CASE
    WHEN v_user.email_verified_at IS NOT NULL THEN 'verified'
    WHEN EXISTS (SELECT 1 FROM platform.user_account u WHERE u.email = v_target AND u.id <> v_user.id) THEN 'taken'
    WHEN v_hour >= 5 OR v_day >= 10 THEN 'limited'
    ELSE 'ok' END;
  IF o_result = 'ok' THEN
    INSERT INTO platform.email_verification (user_id, email, code_hash) VALUES (v_user.id, v_target, p_code) RETURNING id INTO o_id;
  END IF;
  RETURN NEXT;
END $$;

-- L'e-mail n'est pas parti : la demande ne compte pas.
CREATE FUNCTION platform.cancel_email_code(p_id uuid) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public AS
$$ DELETE FROM platform.email_verification WHERE id = p_id AND user_id = app.current_user_id() $$;

-- 'ok' (o_changed : l'adresse du compte a été remplacée), 'invalid', 'expired' (délai, 5 essais, aucune demande), 'taken'.
-- Seul le dernier code demandé compte.
CREATE FUNCTION platform.confirm_email(p_code bytea) RETURNS TABLE (o_result text, o_changed boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS
$$
DECLARE v_user platform.user_account%ROWTYPE; r platform.email_verification%ROWTYPE;
BEGIN
  o_changed := false;
  SELECT * INTO v_user FROM platform.user_account u WHERE u.id = app.current_user_id() AND u.status = 'active' FOR UPDATE;
  SELECT * INTO r FROM platform.email_verification v WHERE v.user_id = v_user.id ORDER BY v.created_at DESC LIMIT 1;
  IF r.id IS NULL OR r.expires_at <= now() OR r.attempts >= 5 OR (v_user.email_verified_at IS NOT NULL AND r.email <> v_user.email) THEN
    o_result := 'expired'; RETURN NEXT; RETURN;
  END IF;
  IF r.code_hash <> p_code THEN
    UPDATE platform.email_verification SET attempts = attempts + 1 WHERE id = r.id;
    o_result := CASE WHEN r.attempts >= 4 THEN 'expired' ELSE 'invalid' END;
    RETURN NEXT; RETURN;
  END IF;

  o_changed := r.email <> v_user.email;
  BEGIN
    UPDATE platform.user_account u SET email = r.email, email_verified_at = COALESCE(u.email_verified_at, now()), updated_at = now() WHERE u.id = v_user.id;
  EXCEPTION WHEN unique_violation THEN -- l'adresse a été prise depuis la demande
    o_result := 'taken'; o_changed := false; RETURN NEXT; RETURN;
  END;
  IF o_changed THEN
    UPDATE hr.employee e SET work_email = r.email
      FROM platform.membership m
     WHERE m.user_id = v_user.id AND e.membership_id = m.id AND e.company_id = m.company_id AND e.work_email = v_user.email;
    -- Un code de mot de passe envoyé à l'ancienne adresse ne sert plus.
    UPDATE platform.password_reset p SET used_at = now() WHERE p.user_id = v_user.id AND p.used_at IS NULL;
  END IF;
  DELETE FROM platform.email_verification v WHERE v.user_id = v_user.id;
  o_result := 'ok';
  RETURN NEXT;
END $$;

REVOKE ALL ON FUNCTION platform.request_email_code(text, bytea), platform.cancel_email_code(uuid), platform.confirm_email(bytea) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION platform.request_email_code(text, bytea), platform.cancel_email_code(uuid), platform.confirm_email(bytea) TO jobly_app;
