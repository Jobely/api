-- Up Migration
-- Jobly — 013 Support d'authentification.
-- La politique RLS de platform.device_session exige de connaître l'utilisateur.
-- Or, au « refresh », seul le hachage du jeton est connu : on passe par des
-- fonctions SECURITY DEFINER minimales (lecture par hachage, révocation d'une famille).

CREATE FUNCTION platform.find_session_by_refresh_hash(p_hash bytea)
RETURNS TABLE (id uuid, user_id uuid, company_id uuid, membership_id uuid,
               token_family uuid, expires_at timestamptz,
               revoked_at timestamptz, revoked_reason text)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, platform AS
$$
  SELECT s.id, s.user_id, s.company_id, s.membership_id, s.token_family,
         s.expires_at, s.revoked_at, s.revoked_reason
  FROM platform.device_session s
  WHERE s.refresh_token_hash = p_hash
$$;

CREATE FUNCTION platform.revoke_session_family(p_family uuid, p_reason text)
RETURNS integer
LANGUAGE sql SECURITY DEFINER
SET search_path = pg_catalog, platform AS
$$
  WITH u AS (
    UPDATE platform.device_session
       SET revoked_at = now(), revoked_reason = p_reason
     WHERE token_family = p_family AND revoked_at IS NULL
    RETURNING 1)
  SELECT count(*)::integer FROM u
$$;

REVOKE ALL ON FUNCTION platform.find_session_by_refresh_hash(bytea) FROM PUBLIC;
REVOKE ALL ON FUNCTION platform.revoke_session_family(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION platform.find_session_by_refresh_hash(bytea) TO jobly_app;
GRANT EXECUTE ON FUNCTION platform.revoke_session_family(uuid, text) TO jobly_app;
