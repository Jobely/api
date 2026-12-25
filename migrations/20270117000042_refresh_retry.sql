-- Up Migration
-- Jobly — 042 Renouvellement de session : une réponse perdue ou deux appels simultanés ne déconnectent plus la personne.
--
-- Un jeton déjà renouvelé reste accepté dans deux cas : la session qu'il a donnée n'a jamais servi (réponse perdue), ou il
-- vient d'être renouvelé (appels simultanés). Sinon, il a été copié : toutes les sessions de l'appareil sont fermées.

ALTER TABLE platform.device_session
  ADD COLUMN rotated_from  uuid REFERENCES platform.device_session(id) ON DELETE SET NULL, -- session dont le jeton a donné celle-ci
  ADD COLUMN first_used_at timestamptz;                                                    -- première requête acceptée ; NULL : jamais servie
CREATE INDEX ON platform.device_session (rotated_from) WHERE rotated_from IS NOT NULL;
CREATE INDEX ON platform.device_session (token_family);

-- Consomme un jeton de renouvellement. 'ok' : l'appelant doit ouvrir la session suivante (rotated_from = o_id) dans la même
-- transaction. Le compte et l'appartenance sont verrouillés AVANT de relire la session : une fermeture (déconnexion, mot de
-- passe, départ) faite au même instant est donc vue, ou attend et ferme aussi la nouvelle session.
CREATE FUNCTION platform.consume_refresh(p_hash bytea, p_simultaneous interval)
RETURNS TABLE (o_result text, o_id uuid, o_user_id uuid, o_company_id uuid, o_membership_id uuid, o_family uuid, o_mfa_verified_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS
$$
DECLARE s platform.device_session; v_retry boolean := false; v_simultaneous boolean;
BEGIN
  o_result := 'invalid';
  SELECT * INTO s FROM platform.device_session d WHERE d.refresh_token_hash = p_hash;
  IF s.id IS NULL OR s.company_id IS NULL OR s.membership_id IS NULL THEN RETURN NEXT; RETURN; END IF;
  PERFORM 1 FROM platform.user_account u WHERE u.id = s.user_id FOR NO KEY UPDATE;
  PERFORM 1 FROM platform.membership m WHERE m.id = s.membership_id FOR SHARE;
  SELECT * INTO s FROM platform.device_session d WHERE d.id = s.id;

  IF s.revoked_at IS NOT NULL THEN
    IF s.revoked_reason NOT IN ('rotated','superseded') THEN RETURN NEXT; RETURN; END IF;
    v_simultaneous := s.revoked_at > clock_timestamp() - p_simultaneous;
    -- Une suivante renouvelée ou fermée volontairement interdit tout nouvel essai.
    SELECT s.revoked_reason = 'rotated' AND s.expires_at > now()
           AND COALESCE(bool_or(n.revoked_at IS NULL) AND bool_and(n.revoked_at IS NULL OR n.revoked_reason = 'superseded')
                        AND (v_simultaneous OR bool_and(n.first_used_at IS NULL)), false)
      INTO v_retry FROM platform.device_session n WHERE n.rotated_from = s.id;
    IF NOT v_retry THEN
      PERFORM platform.revoke_session_family(s.token_family, 'reuse_detected');
      o_result := 'reused'; RETURN NEXT; RETURN;
    END IF;
  ELSIF s.expires_at <= now() THEN RETURN NEXT; RETURN;
  END IF;

  -- Une seule session par appareil, sauf entre deux appels simultanés : on ignore laquelle l'appareil a gardée. Son prochain
  -- renouvellement ferme l'autre ; si l'autre sert encore ensuite à renouveler, c'est une copie.
  IF NOT v_retry OR NOT v_simultaneous THEN
    UPDATE platform.device_session d SET revoked_at = clock_timestamp(), revoked_reason = CASE WHEN d.id = s.id THEN 'rotated' ELSE 'superseded' END
     WHERE d.token_family = s.token_family AND d.revoked_at IS NULL;
  END IF;
  o_result := 'ok'; o_id := s.id; o_user_id := s.user_id; o_company_id := s.company_id; o_membership_id := s.membership_id;
  o_family := s.token_family; o_mfa_verified_at := s.mfa_verified_at;
  RETURN NEXT;
END $$;
REVOKE ALL ON FUNCTION platform.consume_refresh(bytea, interval) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION platform.consume_refresh(bytea, interval) TO jobly_app;
-- platform.find_session_by_refresh_hash ne sert plus qu'à l'ancienne version de l'API, encore en marche pendant le déploiement.
