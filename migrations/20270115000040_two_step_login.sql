-- Up Migration
-- Jobly — 040 Double authentification : application d'authentification (TOTP), codes de secours, règle de l'entreprise.
--
-- Le secret est chiffré par l'API (ACCOUNT_ENCRYPTION_KEY) ; un code de secours n'est gardé que haché. Une session d'un
-- compte protégé n'est valable que si elle a donné un code (device_session.mfa_verified_at) : DbService.withContext le vérifie.

ALTER TABLE platform.mfa_factor ADD COLUMN last_step bigint NOT NULL DEFAULT 0;      -- un code ne sert qu'une fois
CREATE UNIQUE INDEX mfa_factor_one_per_type ON platform.mfa_factor (user_id, factor_type);
DROP POLICY mfa_self ON platform.mfa_factor;                                         -- jamais lisible avant le mot de passe
CREATE POLICY mfa_own ON platform.mfa_factor USING (user_id = app.current_user_id()) WITH CHECK (user_id = app.current_user_id());
REVOKE ALL ON platform.mfa_factor FROM PUBLIC, jobly_payroll;

CREATE TABLE platform.mfa_recovery_code (
  user_id    uuid NOT NULL REFERENCES platform.user_account(id),
  code_hash  bytea NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  used_at    timestamptz,
  PRIMARY KEY (user_id, code_hash)
);
ALTER TABLE platform.mfa_recovery_code ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform.mfa_recovery_code FORCE ROW LEVEL SECURITY;
CREATE POLICY recovery_own ON platform.mfa_recovery_code USING (user_id = app.current_user_id()) WITH CHECK (user_id = app.current_user_id());
REVOKE ALL ON platform.mfa_recovery_code FROM PUBLIC, jobly_app, jobly_payroll;
GRANT SELECT, INSERT, DELETE, UPDATE (used_at) ON platform.mfa_recovery_code TO jobly_app;

-- Règle de l'entreprise ; sans ligne : la protection est seulement conseillée.
CREATE TABLE platform.security_policy (
  company_id   uuid PRIMARY KEY REFERENCES platform.company(id),
  mfa_required text NOT NULL CHECK (mfa_required IN ('off','sensitive','all')),      -- sensitive : propriétaire, paie, finance
  since        timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE platform.security_policy ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform.security_policy FORCE ROW LEVEL SECURITY;
CREATE POLICY policy_read ON platform.security_policy FOR SELECT USING (company_id = app.current_company());
REVOKE ALL ON platform.security_policy FROM PUBLIC, jobly_app, jobly_payroll;
GRANT SELECT ON platform.security_policy TO jobly_app;

ALTER TABLE platform.notification
  DROP CONSTRAINT notification_known_kind,
  ADD CONSTRAINT notification_known_kind CHECK (kind IN (
    'hours.to_review','hours.disputed','hours.correction_requested','hours.entered_for_you','hours.changed_for_you',
    'leave.requested','leave.declared','leave.withdrawn','leave.approved','leave.rejected','leave.cancelled','leave.entered_for_you',
    'pay.prepared','pay.validated','pay.payout',
    'team.manager_changed','team.member_assigned','team.role_granted','team.invitation_accepted',
    'reminder.hours_missing','reminder.hours_to_review','reminder.leave_to_review','reminder.month_to_close',
    'security.new_login','security.mfa_required','security.mfa_reset'));              -- jamais coupées : hors des catégories réglables

CREATE FUNCTION platform.mfa_active(p_user uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS
$$ SELECT EXISTS (SELECT 1 FROM platform.mfa_factor f WHERE f.user_id = p_user AND f.factor_type = 'totp' AND f.confirmed_at IS NOT NULL) $$;

-- Date à partir de laquelle cette personne ne peut plus travailler sans protection ; NULL si elle n'est pas concernée.
-- 7 jours après la règle, l'arrivée ou la nouvelle responsabilité.
CREATE FUNCTION platform.mfa_deadline(p_membership uuid) RETURNS timestamptz
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS
$$
  SELECT greatest(p.since, m.activated_at, CASE WHEN p.mfa_required = 'sensitive' THEN r.since END) + interval '7 days'
  FROM platform.membership m
  JOIN platform.security_policy p ON p.company_id = m.company_id AND p.mfa_required <> 'off'
  LEFT JOIN LATERAL (
    SELECT min(ra.created_at) AS since FROM iam.role_assignment ra JOIN iam.role x ON x.id = ra.role_id
    WHERE ra.membership_id = m.id AND ra.company_id = m.company_id AND ra.revoked_at IS NULL
      AND ra.valid_from <= current_date AND (ra.valid_to IS NULL OR ra.valid_to >= current_date)
      AND x.is_system AND x.code IN ('company_owner','payroll_manager','finance_manager')) r ON true
  WHERE m.id = p_membership AND m.status = 'active' AND (p.mfa_required = 'all' OR r.since IS NOT NULL)
$$;

-- Propriétaire seulement. 'enable_first' : il doit d'abord protéger son propre compte, sinon il s'enfermerait dehors.
CREATE FUNCTION platform.set_mfa_policy(p_required text) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS
$$
DECLARE v_company uuid := app.current_company(); v_actor uuid := app.current_membership_id(); v_changed integer;
BEGIN
  IF v_actor IS NULL OR NOT iam.is_owner(v_actor) THEN RAISE EXCEPTION 'Réservé au propriétaire' USING ERRCODE = '42501'; END IF;
  IF p_required <> 'off' AND NOT platform.mfa_active(app.current_user_id()) THEN RETURN 'enable_first'; END IF;
  INSERT INTO platform.security_policy AS s (company_id, mfa_required) VALUES (v_company, p_required)
  ON CONFLICT (company_id) DO UPDATE SET mfa_required = excluded.mfa_required, since = now() WHERE s.mfa_required <> excluded.mfa_required;
  GET DIAGNOSTICS v_changed = ROW_COUNT;
  IF v_changed = 1 AND p_required <> 'off' THEN
    PERFORM platform.add_notifications(v_company, v_actor, ARRAY(
      SELECT m.id FROM platform.membership m WHERE m.company_id = v_company AND m.status = 'active'
        AND platform.mfa_deadline(m.id) IS NOT NULL AND NOT platform.mfa_active(m.user_id)),
      'security.mfa_required', NULL, NULL, '{}', NULL);
  END IF;
  RETURN 'ok';
END $$;

-- Qui est protégé, pour le propriétaire.
CREATE FUNCTION platform.mfa_members()
RETURNS TABLE (o_employee uuid, o_first_name text, o_last_name text, o_enabled boolean, o_deadline timestamptz, o_owner boolean)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS
$$
BEGIN
  IF app.current_membership_id() IS NULL OR NOT iam.is_owner(app.current_membership_id()) THEN
    RAISE EXCEPTION 'Réservé au propriétaire' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY SELECT e.id, e.first_name::text, e.last_name::text, platform.mfa_active(m.user_id), platform.mfa_deadline(m.id), iam.is_owner(m.id)
    FROM platform.membership m JOIN hr.employee e ON e.membership_id = m.id AND e.company_id = m.company_id
    WHERE m.company_id = app.current_company() AND m.status = 'active' ORDER BY e.last_name, e.first_name, e.id;
END $$;

-- Retire la protection et ferme toutes les sessions ; non accordée : seules les deux fonctions suivantes l'appellent.
CREATE FUNCTION platform.clear_mfa(p_user uuid, p_actor uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS
$$
BEGIN
  DELETE FROM platform.mfa_recovery_code WHERE user_id = p_user;
  DELETE FROM platform.mfa_factor WHERE user_id = p_user;
  UPDATE platform.device_session SET revoked_at = now(), revoked_reason = 'mfa_reset' WHERE user_id = p_user AND revoked_at IS NULL;
  PERFORM platform.add_notifications(m.company_id, p_actor, ARRAY[m.id], 'security.mfa_reset', NULL, NULL, '{}', NULL)
    FROM platform.membership m WHERE m.user_id = p_user AND m.status = 'active';
END $$;

-- Téléphone et codes perdus : le propriétaire, pour un collaborateur de cette seule entreprise. 'support' : un propriétaire, ou une
-- personne présente ailleurs ; la demande passe alors par l'administration de la plateforme.
CREATE FUNCTION platform.reset_employee_mfa(p_employee uuid) RETURNS TABLE (o_result text, o_email text, o_first_name text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS
$$
DECLARE v_actor uuid := app.current_membership_id(); v_member uuid; v_user uuid;
BEGIN
  IF v_actor IS NULL OR NOT iam.is_owner(v_actor) THEN RAISE EXCEPTION 'Réservé au propriétaire' USING ERRCODE = '42501'; END IF;
  SELECT m.id, m.user_id, u.email::text, e.first_name INTO v_member, v_user, o_email, o_first_name
    FROM hr.employee e JOIN platform.membership m ON m.id = e.membership_id AND m.company_id = e.company_id AND m.status = 'active'
    JOIN platform.user_account u ON u.id = m.user_id
    WHERE e.company_id = app.current_company() AND e.id = p_employee FOR UPDATE OF u;
  IF v_user IS NULL THEN o_result := 'not_found';
  ELSIF iam.is_owner(v_member) OR EXISTS (SELECT 1 FROM platform.membership x WHERE x.user_id = v_user AND x.id <> v_member AND x.status IN ('active','suspended')) THEN
    o_result := 'support';
  ELSIF NOT platform.mfa_active(v_user) THEN o_result := 'not_enabled';
  ELSE PERFORM platform.clear_mfa(v_user, v_actor); o_result := 'ok';
  END IF;
  RETURN NEXT;
END $$;

-- Administration de la plateforme, après vérification de l'identité. Tracé aussi dans le journal de chaque entreprise concernée.
CREATE FUNCTION platform.admin_reset_mfa(p_email text) RETURNS TABLE (o_user uuid, o_email text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS
$$
BEGIN
  SELECT u.id, u.email::text INTO o_user, o_email FROM platform.user_account u WHERE u.email = p_email::citext FOR UPDATE;
  IF o_user IS NULL OR NOT platform.mfa_active(o_user) THEN RETURN; END IF;
  PERFORM platform.clear_mfa(o_user, NULL);
  INSERT INTO audit.audit_log (company_id, action, resource_type, resource_id, details)
  SELECT m.company_id, 'account.mfa_reset', 'employee', e.id, '{"by":"support"}'
    FROM platform.membership m JOIN hr.employee e ON e.membership_id = m.id AND e.company_id = m.company_id
   WHERE m.user_id = o_user AND m.status = 'active' ORDER BY m.company_id;
  RETURN NEXT;
END $$;

REVOKE ALL ON FUNCTION platform.mfa_active(uuid), platform.mfa_deadline(uuid), platform.set_mfa_policy(text), platform.mfa_members(),
  platform.clear_mfa(uuid, uuid), platform.reset_employee_mfa(uuid), platform.admin_reset_mfa(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION platform.mfa_active(uuid), platform.mfa_deadline(uuid), platform.set_mfa_policy(text), platform.mfa_members(),
  platform.reset_employee_mfa(uuid) TO jobly_app;
GRANT EXECUTE ON FUNCTION platform.admin_reset_mfa(text) TO jobly_platform_admin;
