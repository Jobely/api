-- Up Migration
-- Jobly — 016 Invitations : mode d'envoi, unicité et acceptation.

-- 'email' : lien envoyé par Jobely, inconnu de l'administrateur (prouve l'adresse).
-- 'link'  : lien remis à l'administrateur, qui le partage lui-même (ne prouve rien).
ALTER TABLE platform.invitation
  ADD COLUMN delivery text NOT NULL DEFAULT 'link' CHECK (delivery IN ('email','link'));

-- Une seule invitation ouverte par adresse et par collaborateur (une invitation expirée
-- reste « ouverte » jusqu'à son renouvellement, qui la révoque).
CREATE UNIQUE INDEX invitation_open_email ON platform.invitation (company_id, email)
  WHERE accepted_at IS NULL AND revoked_at IS NULL;
CREATE UNIQUE INDEX invitation_open_employee ON platform.invitation (company_id, employee_id)
  WHERE accepted_at IS NULL AND revoked_at IS NULL;

-- L'invité n'a ni compte ni contexte d'entreprise : comme en 013, on passe par des
-- fonctions SECURITY DEFINER minimales, dont la clé est le hachage du jeton.
CREATE FUNCTION platform.find_invitation_by_token_hash(p_hash bytea)
RETURNS TABLE (email text, first_name text, company_name text, expires_at timestamptz, user_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS
$$
  SELECT i.email::text, e.first_name, c.display_name, i.expires_at, u.id
  FROM platform.invitation i
  JOIN platform.company c ON c.id = i.company_id AND c.status = 'active'
  JOIN hr.employee e ON e.id = i.employee_id AND e.company_id = i.company_id
  LEFT JOIN platform.user_account u ON u.email = i.email
  WHERE i.token_hash = p_hash AND i.accepted_at IS NULL AND i.revoked_at IS NULL
    AND i.expires_at > now() AND e.membership_id IS NULL AND e.status <> 'archived'
$$;

-- Acceptation atomique. L'API a déjà vérifié le mot de passe si le compte existe (p_user) ;
-- sinon elle fournit le hachage du nouveau mot de passe (p_password_hash).
-- Le rôle attribué est TOUJOURS « employee » : une invitation ne donne aucun autre droit.
CREATE FUNCTION platform.accept_invitation(p_hash bytea, p_user uuid, p_password_hash text)
RETURNS TABLE (o_user_id uuid, o_company_id uuid, o_membership_id uuid, o_company_name text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS
$$
DECLARE
  v_inv platform.invitation%ROWTYPE; v_user uuid; v_member uuid; v_name text;
BEGIN
  -- Même ordre de verrouillage que l'API (fiche, puis invitation) : pas d'interblocage.
  PERFORM 1 FROM hr.employee e
   WHERE e.id = (SELECT i.employee_id FROM platform.invitation i WHERE i.token_hash = p_hash) FOR UPDATE;
  SELECT i.* INTO v_inv FROM platform.invitation i WHERE i.token_hash = p_hash FOR UPDATE;
  IF v_inv.id IS NULL OR v_inv.accepted_at IS NOT NULL OR v_inv.revoked_at IS NOT NULL
     OR v_inv.expires_at <= now() THEN
    RAISE EXCEPTION 'INVITATION_INVALID' USING ERRCODE = 'JB020';
  END IF;
  SELECT c.display_name INTO v_name FROM platform.company c
   WHERE c.id = v_inv.company_id AND c.status = 'active';
  PERFORM 1 FROM hr.employee e
   WHERE e.id = v_inv.employee_id AND e.company_id = v_inv.company_id
     AND e.membership_id IS NULL AND e.status <> 'archived';
  IF v_name IS NULL OR NOT FOUND THEN
    RAISE EXCEPTION 'INVITATION_INVALID' USING ERRCODE = 'JB020';
  END IF;
  IF NOT billing.has_active_access(v_inv.company_id) THEN
    RAISE EXCEPTION 'SUBSCRIPTION_RESTRICTED' USING ERRCODE = 'JB001';
  END IF;

  IF p_user IS NULL THEN
    IF p_password_hash IS NULL THEN RAISE EXCEPTION 'Mot de passe manquant'; END IF;
    -- Course : si le compte vient d'être créé ailleurs, son mot de passe n'est jamais remplacé.
    INSERT INTO platform.user_account (email, password_hash, status)
    VALUES (v_inv.email, p_password_hash, 'active')
    ON CONFLICT (email) DO NOTHING RETURNING id INTO v_user;
  ELSE
    SELECT u.id INTO v_user FROM platform.user_account u
     WHERE u.id = p_user AND u.email = v_inv.email AND u.status = 'active';
  END IF;
  IF v_user IS NULL THEN
    RAISE EXCEPTION 'INVITATION_INVALID' USING ERRCODE = 'JB020';
  END IF;

  INSERT INTO platform.membership (company_id, user_id, status, activated_at)
  VALUES (v_inv.company_id, v_user, 'active', now())
  ON CONFLICT (company_id, user_id) DO NOTHING RETURNING id INTO v_member;
  IF v_member IS NULL THEN
    RAISE EXCEPTION 'ALREADY_MEMBER' USING ERRCODE = 'JB021';
  END IF;

  INSERT INTO iam.role_assignment (company_id, membership_id, role_id, scope_type, granted_by_membership_id)
  SELECT v_inv.company_id, v_member, r.id, 'company', v_inv.invited_by_membership_id
  FROM iam.role r WHERE r.is_system AND r.code = 'employee';

  UPDATE hr.employee e
     SET membership_id = v_member, work_email = COALESCE(e.work_email, v_inv.email),
         status = CASE WHEN e.status = 'pending' THEN 'active' ELSE e.status END
   WHERE e.id = v_inv.employee_id;
  UPDATE platform.invitation SET accepted_at = now() WHERE id = v_inv.id;
  IF v_inv.delivery = 'email' THEN
    UPDATE platform.user_account SET email_verified_at = COALESCE(email_verified_at, now()) WHERE id = v_user;
  END IF;

  INSERT INTO audit.audit_log (company_id, actor_user_id, actor_membership_id, action,
                               resource_type, resource_id, details)
  VALUES (v_inv.company_id, v_user, v_member, 'invitation.accepted', 'employee', v_inv.employee_id,
          jsonb_build_object('delivery', v_inv.delivery, 'existing_account', p_user IS NOT NULL));

  RETURN QUERY SELECT v_user, v_inv.company_id, v_member, v_name;
END $$;

REVOKE ALL ON FUNCTION platform.find_invitation_by_token_hash(bytea) FROM PUBLIC;
REVOKE ALL ON FUNCTION platform.accept_invitation(bytea, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION platform.find_invitation_by_token_hash(bytea) TO jobly_app;
GRANT EXECUTE ON FUNCTION platform.accept_invitation(bytea, uuid, text) TO jobly_app;
