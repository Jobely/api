-- Up Migration
-- Jobly — 021 Mot de passe provisoire des collaborateurs invités.

-- Non nul : le mot de passe actuel est provisoire. L'API n'autorise alors que son changement,
-- et le refuse à la connexion après cette date.
ALTER TABLE platform.user_account ADD COLUMN temporary_password_expires_at timestamptz;

-- Le lien reste utilisable après l'acceptation tant que l'invité n'a pas choisi son propre mot de
-- passe (password_pending) : il peut en obtenir un nouveau s'il a perdu ou laissé expirer le premier.
DROP FUNCTION platform.find_invitation_by_token_hash(bytea);
CREATE FUNCTION platform.find_invitation_by_token_hash(p_hash bytea)
RETURNS TABLE (email text, first_name text, company_name text, expires_at timestamptz, user_id uuid, password_pending boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS
$$
  SELECT i.email::text, e.first_name, c.display_name, i.expires_at, u.id, e.membership_id IS NOT NULL
  FROM platform.invitation i
  JOIN platform.company c ON c.id = i.company_id AND c.status = 'active'
  JOIN hr.employee e ON e.id = i.employee_id AND e.company_id = i.company_id
  LEFT JOIN platform.user_account u ON u.email = i.email
  WHERE i.token_hash = p_hash AND i.revoked_at IS NULL AND i.expires_at > now() AND e.status <> 'archived'
    AND ((i.accepted_at IS NULL AND e.membership_id IS NULL)
      OR (u.status = 'active' AND u.temporary_password_expires_at IS NOT NULL
          AND EXISTS (SELECT 1 FROM platform.membership m
                      WHERE m.id = e.membership_id AND m.user_id = u.id AND m.status = 'active')))
$$;

-- Crée le compte avec un mot de passe provisoire, ou en remplace un qui n'a jamais été changé.
-- Un mot de passe choisi par son titulaire n'est JAMAIS remplacé.
CREATE FUNCTION platform.accept_invitation_temporary(p_hash bytea, p_password_hash text, p_policy_version text, p_days integer)
RETURNS TABLE (o_email text, o_expires_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS
$$
DECLARE
  v_inv platform.invitation%ROWTYPE; v_user uuid; v_member uuid; v_until timestamptz := now() + make_interval(days => p_days);
BEGIN
  IF COALESCE(p_policy_version, '') = '' OR COALESCE(p_password_hash, '') = '' OR p_days NOT BETWEEN 1 AND 30 THEN
    RAISE EXCEPTION 'Paramètre manquant';
  END IF;
  -- Même ordre de verrouillage que platform.accept_invitation : fiche, puis invitation.
  SELECT e.membership_id INTO v_member FROM hr.employee e
   WHERE e.id = (SELECT i.employee_id FROM platform.invitation i WHERE i.token_hash = p_hash) FOR UPDATE;

  IF v_member IS NULL THEN
    SELECT a.o_user_id INTO v_user FROM platform.accept_invitation(p_hash, NULL, p_password_hash, p_policy_version) a;
    UPDATE platform.user_account SET temporary_password_expires_at = v_until WHERE id = v_user;
  ELSE
    SELECT i.* INTO v_inv FROM platform.invitation i WHERE i.token_hash = p_hash FOR UPDATE;
    SELECT f.user_id INTO v_user FROM platform.find_invitation_by_token_hash(p_hash) f WHERE f.password_pending;
    IF v_user IS NULL THEN
      RAISE EXCEPTION 'INVITATION_INVALID' USING ERRCODE = 'JB020';
    END IF;
    IF NOT billing.has_active_access(v_inv.company_id) THEN
      RAISE EXCEPTION 'SUBSCRIPTION_RESTRICTED' USING ERRCODE = 'JB001';
    END IF;
    UPDATE platform.user_account
       SET password_hash = p_password_hash, temporary_password_expires_at = v_until, failed_login_count = 0, locked_until = NULL
     WHERE id = v_user AND temporary_password_expires_at IS NOT NULL;
    IF NOT FOUND THEN -- le titulaire vient de choisir son mot de passe
      RAISE EXCEPTION 'INVITATION_INVALID' USING ERRCODE = 'JB020';
    END IF;
    UPDATE platform.device_session SET revoked_at = now(), revoked_reason = 'temporary_password_renewed'
     WHERE user_id = v_user AND revoked_at IS NULL;
    UPDATE platform.invitation
       SET accepted_at = COALESCE(accepted_at, now()), privacy_policy_version = p_policy_version WHERE id = v_inv.id;
    INSERT INTO audit.audit_log (company_id, actor_user_id, actor_membership_id, action, resource_type, resource_id, details)
    VALUES (v_inv.company_id, v_user, v_member, 'invitation.temporary_access_renewed', 'employee', v_inv.employee_id,
            jsonb_build_object('delivery', v_inv.delivery));
  END IF;
  RETURN QUERY SELECT u.email::text, v_until FROM platform.user_account u WHERE u.id = v_user;
END $$;

-- Adresse d'un membre de l'entreprise courante qui n'a jamais choisi son mot de passe (sinon NULL) :
-- seul cas où un membre peut être invité de nouveau.
CREATE FUNCTION platform.member_awaiting_password(p_membership uuid) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS
$$
  SELECT u.email::text FROM platform.membership m JOIN platform.user_account u ON u.id = m.user_id
  WHERE m.id = p_membership AND m.company_id = app.current_company() AND m.status = 'active'
    AND u.status = 'active' AND u.temporary_password_expires_at IS NOT NULL
$$;

REVOKE ALL ON FUNCTION platform.find_invitation_by_token_hash(bytea) FROM PUBLIC;
REVOKE ALL ON FUNCTION platform.accept_invitation_temporary(bytea, text, text, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION platform.member_awaiting_password(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION platform.find_invitation_by_token_hash(bytea) TO jobly_app;
GRANT EXECUTE ON FUNCTION platform.accept_invitation_temporary(bytea, text, text, integer) TO jobly_app;
GRANT EXECUTE ON FUNCTION platform.member_awaiting_password(uuid) TO jobly_app;
