-- Up Migration
-- Jobly — 049 Suppression de compte et preuve d'accord.
--
-- Deux cas, décidés ici et nulle part ailleurs :
--   * compte simple : effacé aussitôt. La fiche, les heures, les absences et la paie restent à l'entreprise, qui doit les garder ;
--   * seul propriétaire d'une entreprise : l'entreprise et le compte sont effacés ensemble, 30 jours plus tard. D'ici là tout
--     fonctionne, chacun est prévenu et le propriétaire peut annuler.
-- Une entreprise qui a payé garde son nom et ses factures (comptabilité), et rien d'autre.
-- L'appartenance d'un compte effacé reste, vide de toute donnée personnelle : l'historique garde ainsi le nom inscrit sur la fiche.

ALTER TABLE platform.company
  ADD COLUMN deletion_requested_at timestamptz,
  ADD COLUMN deletion_at           timestamptz,
  ADD COLUMN deletion_requested_by uuid,       -- compte du propriétaire ; sans clé étrangère, il disparaît avec elle
  ADD CONSTRAINT company_deletion_complete CHECK (num_nulls(deletion_requested_at, deletion_at, deletion_requested_by) IN (0, 3));
CREATE INDEX company_deletion_due ON platform.company (deletion_at) WHERE deletion_at IS NOT NULL;

ALTER TABLE platform.membership ADD COLUMN account_deleted_at timestamptz;
ALTER TABLE platform.user_account
  DROP CONSTRAINT user_account_status_check,
  ADD CONSTRAINT user_account_status_check CHECK (status IN ('pending','active','locked','disabled','deleted'));

ALTER TABLE platform.notification DROP CONSTRAINT notification_known_kind;
ALTER TABLE platform.notification ADD CONSTRAINT notification_known_kind CHECK (kind IN (
  'hours.to_review','hours.disputed','hours.correction_requested','hours.entered_for_you','hours.changed_for_you','leave.requested','leave.declared','leave.withdrawn','leave.approved','leave.rejected','leave.cancelled','leave.entered_for_you','pay.prepared','pay.validated','pay.payout','team.manager_changed','team.member_assigned','team.role_granted','team.invitation_accepted','team.data_requested','team.data_answered','team.account_deleted','reminder.hours_missing','reminder.hours_to_review','reminder.leave_to_review','reminder.month_to_close','security.new_login','security.mfa_required','security.mfa_reset','company.deletion_planned','company.deletion_cancelled'));

-- Preuve d'accord : une ligne par texte et par version, écrite à la création du compte.
ALTER TABLE platform.consent_record ADD CONSTRAINT consent_known_purpose CHECK (purpose IN ('terms','privacy_policy')) NOT VALID;
CREATE UNIQUE INDEX consent_once ON platform.consent_record (company_id, user_id, purpose, version);
REVOKE UPDATE, DELETE ON platform.consent_record FROM jobly_app;

-- ------------------------------------------------------------------ effacement d'une entreprise : seule exception à l'ajout seul
-- Vrai seulement dans platform.purge_next_company, exécutée par le propriétaire de la base : l'API ne peut pas l'obtenir en posant le réglage.
CREATE FUNCTION app.purging() RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT COALESCE(current_setting('app.purging', true) = 'on', false)
     AND current_user = (SELECT pg_get_userbyid(c.relowner) FROM pg_class c WHERE c.oid = 'platform.company'::regclass)
$$;

CREATE OR REPLACE FUNCTION app.forbid_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' AND app.purging() THEN RETURN OLD; END IF;
  RAISE EXCEPTION 'La table % est en ajout seul (append-only)', TG_TABLE_NAME
    USING ERRCODE = 'JB900';
END $$;

DROP TRIGGER last_owner_guard ON iam.role_assignment;
CREATE TRIGGER last_owner_guard BEFORE DELETE OR UPDATE ON iam.role_assignment
  FOR EACH ROW WHEN (NOT app.purging()) EXECUTE FUNCTION iam.guard_last_owner();

-- Une entreprise qui va être effacée ne commande plus rien.
CREATE FUNCTION billing.guard_deletion() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM platform.company WHERE id = NEW.company_id AND deletion_at IS NOT NULL) THEN
    RAISE EXCEPTION 'company_deletion_planned' USING ERRCODE = 'JB030';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER deletion_guard BEFORE INSERT ON billing.invoice FOR EACH ROW EXECUTE FUNCTION billing.guard_deletion();

-- Pas de rappel d'abonnement à une entreprise qui va être effacée (seul changement : « deletion_at IS NULL »).
CREATE OR REPLACE FUNCTION billing.claim_reminders(p_limit integer)
 RETURNS TABLE(o_id uuid, o_kind text, o_email text, o_first_name text, o_company_name text, o_plan_name text, o_ends_at timestamp with time zone, o_grace_ends_at timestamp with time zone, o_timezone text, o_days_left integer)
 LANGUAGE sql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'billing'
AS $function$
  WITH candidate AS (
    SELECT s.company_id, z.tz, x.kind,
           CASE WHEN x.kind <> 'trial' THEN p.id END AS period_id,
           CASE WHEN x.kind = 'trial' THEN s.trial_ends_at END AS trial_ends_at,
           -- Jours restants avant la fin de l'essai, l'échéance ou le blocage.
           CASE x.kind WHEN 'trial'   THEN (s.trial_ends_at AT TIME ZONE z.tz)::date - (now() AT TIME ZONE z.tz)::date
                       WHEN 'renewal' THEN billing.renewal_days_left(s.company_id)
                       WHEN 'grace'   THEN (p.grace_ends_at AT TIME ZONE z.tz)::date - (now() AT TIME ZONE z.tz)::date END AS days_left
    FROM billing.subscription s
    JOIN platform.company c ON c.id = s.company_id AND c.status = 'active' AND c.deletion_at IS NULL
    CROSS JOIN LATERAL (SELECT app.safe_timezone(c.default_timezone) AS tz) z
    LEFT JOIN LATERAL (SELECT pp.id, pp.ends_at, pp.grace_ends_at FROM billing.paid_period pp
      WHERE pp.company_id = s.company_id AND pp.superseded_at IS NULL ORDER BY pp.ends_at DESC LIMIT 1) p ON true
    -- subscription_state écarte déjà les entreprises résiliées, suspendues ou bloquées.
    CROSS JOIN LATERAL (SELECT CASE billing.subscription_state(s.company_id)
      WHEN 'trialing' THEN 'trial' WHEN 'active' THEN 'renewal' WHEN 'grace' THEN 'grace' END AS kind) x
    WHERE (s.trial_ends_at BETWEEN now() AND now() + interval '5 days' OR p.ends_at < now() + interval '9 days' AND p.grace_ends_at > now())
      -- Heures de journée de l'entreprise : jamais un e-mail en pleine nuit.
      AND extract(hour FROM now() AT TIME ZONE z.tz) BETWEEN 8 AND 19
  ), due AS (
    SELECT k.*, m.id AS membership_id,
           CASE k.kind WHEN 'grace' THEN CASE WHEN k.days_left > 1 THEN 0 ELSE 1 END
                       ELSE CASE WHEN k.days_left > 3 THEN 7 WHEN k.days_left > 1 THEN 3 ELSE 1 END END AS stage
    FROM candidate k
    JOIN platform.membership m ON m.company_id = k.company_id AND m.status = 'active'
    JOIN platform.user_account u ON u.id = m.user_id AND u.status = 'active'
    WHERE (k.kind = 'trial' AND k.days_left <= 3 OR k.kind = 'renewal' AND k.days_left <= 7 OR k.kind = 'grace')
      AND EXISTS (SELECT 1 FROM iam.effective_permissions(m.id) ep WHERE ep.permission_code = 'subscriptions.manage')
  ), todo AS (
    SELECT * FROM due
    WHERE NOT EXISTS (SELECT 1 FROM billing.reminder r
      WHERE r.company_id = due.company_id AND r.kind = due.kind AND r.stage = due.stage AND r.membership_id = due.membership_id
        AND r.paid_period_id IS NOT DISTINCT FROM due.period_id AND r.trial_ends_at IS NOT DISTINCT FROM due.trial_ends_at
        AND (r.sent_at IS NOT NULL OR r.next_attempt_at > now() OR r.attempts >= 5))
    ORDER BY company_id, membership_id LIMIT p_limit
  ), claimed AS (
    INSERT INTO billing.reminder AS r (company_id, kind, paid_period_id, trial_ends_at, stage, membership_id, next_attempt_at)
    SELECT company_id, kind, period_id, trial_ends_at, stage, membership_id, now() + interval '30 minutes' FROM todo ORDER BY company_id, membership_id
    -- Condition relue après verrouillage : une autre instance a pu réserver la ligne entre-temps.
    ON CONFLICT ON CONSTRAINT reminder_once DO UPDATE
      SET attempts = r.attempts + 1, next_attempt_at = excluded.next_attempt_at
      WHERE r.sent_at IS NULL AND r.next_attempt_at <= now() AND r.attempts < 5
    RETURNING r.id, r.membership_id
  )
  SELECT k.id, t.kind, u.email::text, e.first_name, c.display_name, pl.name,
         COALESCE(p.ends_at, t.trial_ends_at), p.grace_ends_at, t.tz, t.days_left
  FROM claimed k
  JOIN todo t ON t.membership_id = k.membership_id
  JOIN platform.company c ON c.id = t.company_id
  JOIN platform.membership m ON m.id = k.membership_id
  JOIN platform.user_account u ON u.id = m.user_id
  LEFT JOIN billing.paid_period p ON p.id = t.period_id
  LEFT JOIN billing.plan pl ON pl.id = p.plan_id
  LEFT JOIN hr.employee e ON e.company_id = m.company_id AND e.membership_id = m.id
$function$;

-- ------------------------------------------------------------------ règles
/* Entreprises dont cette personne est le seul propriétaire. */
CREATE FUNCTION platform.solely_owned(p_user uuid) RETURNS SETOF uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT m.company_id FROM platform.membership m JOIN platform.company c ON c.id = m.company_id AND c.status = 'active'
  WHERE m.user_id = p_user AND m.status = 'active' AND iam.is_owner(m.id)
    AND NOT EXISTS (SELECT 1 FROM platform.membership o
                    WHERE o.company_id = m.company_id AND o.id <> m.id AND o.status = 'active' AND iam.is_owner(o.id))
$$;

/* Efface ce qui n'appartient qu'à la personne. Les lignes gardées ne portent plus que des identifiants sans signification. */
CREATE FUNCTION platform.erase_personal(p_user uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  DELETE FROM platform.push_device d USING platform.device_session s WHERE s.token_family = d.family AND s.user_id = p_user;
  DELETE FROM platform.device_session WHERE user_id = p_user;
  DELETE FROM platform.login_event WHERE user_id = p_user;
  DELETE FROM platform.mfa_recovery_code WHERE user_id = p_user;
  DELETE FROM platform.mfa_factor WHERE user_id = p_user;
  DELETE FROM platform.password_reset WHERE user_id = p_user;
  DELETE FROM platform.email_verification WHERE user_id = p_user;
END $$;

/* Compte simple. L'appelant a vérifié que la personne n'est seule propriétaire d'aucune entreprise. */
CREATE FUNCTION platform.erase_account(p_user uuid, p_ip inet, p_agent text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE m record;
BEGIN
  FOR m IN
    SELECT x.id, x.company_id, x.status = 'active' AS present, e.id AS employee, e.status AS state
    FROM platform.membership x LEFT JOIN hr.employee e ON e.company_id = x.company_id AND e.membership_id = x.id
    WHERE x.user_id = p_user ORDER BY x.company_id
  LOOP
    UPDATE iam.role_assignment SET revoked_at = now() WHERE membership_id = m.id AND revoked_at IS NULL;
    UPDATE iam.permission_grant SET revoked_at = now() WHERE membership_id = m.id AND revoked_at IS NULL;
    UPDATE platform.membership SET status = 'left', deactivated_at = COALESCE(deactivated_at, now()), account_deleted_at = now(),
           muted_notifications = '{}' WHERE id = m.id;
    DELETE FROM platform.notification WHERE membership_id = m.id;
    DELETE FROM platform.push_device WHERE membership_id = m.id;
    DELETE FROM platform.ai_message WHERE conversation_id IN (SELECT c.id FROM platform.ai_conversation c WHERE c.membership_id = m.id);
    DELETE FROM platform.ai_conversation WHERE membership_id = m.id;
    DELETE FROM platform.ai_usage WHERE membership_id = m.id;
    INSERT INTO audit.audit_log (company_id, actor_user_id, actor_membership_id, action, resource_type, resource_id, ip_address, user_agent)
    VALUES (m.company_id, p_user, m.id, 'account.deleted', 'employee', m.employee, p_ip, left(p_agent, 300));
    IF m.present AND m.state <> 'archived' THEN
      PERFORM platform.add_notifications(m.company_id, m.id,
        ARRAY(SELECT o.id FROM platform.membership o WHERE o.company_id = m.company_id AND o.status = 'active' AND iam.can_company(o.id, 'employees.archive')),
        'team.account_deleted', m.employee, m.employee, '{}'::jsonb, NULL);
    END IF;
  END LOOP;
  PERFORM platform.erase_personal(p_user);
  UPDATE platform.user_account
     SET email = 'supprime-' || p_user || '@compte.invalid', password_hash = NULL, status = 'deleted', email_verified_at = NULL, locale = 'fr',
         failed_login_count = 0, locked_until = NULL, last_login_at = NULL, temporary_password_expires_at = NULL
   WHERE id = p_user;
END $$;

-- ------------------------------------------------------------------ demande, annulation
/* Aucune ligne : le compte est effacé. Sinon, une ligne par entreprise qui sera effacée avec lui. */
CREATE FUNCTION platform.delete_own_account(p_days integer, p_ip inet, p_agent text)
RETURNS TABLE (o_company uuid, o_name text, o_at timestamptz, o_date date, o_new boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
#variable_conflict use_column
DECLARE v_user uuid := app.current_user_id(); v_owned uuid[]; c record;
BEGIN
  IF v_user IS NULL OR p_days NOT BETWEEN 1 AND 90 THEN RAISE EXCEPTION 'Suppression hors contexte' USING ERRCODE = '42501'; END IF;
  -- Même ordre que l'archivage : entreprises, puis compte. Deux propriétaires ne peuvent pas partir en même temps.
  PERFORM 1 FROM platform.company x WHERE x.id IN (SELECT m.company_id FROM platform.membership m WHERE m.user_id = v_user) ORDER BY x.id FOR NO KEY UPDATE;
  PERFORM 1 FROM platform.user_account u WHERE u.id = v_user AND u.status = 'active' FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Compte introuvable' USING ERRCODE = '42501'; END IF;

  v_owned := ARRAY(SELECT platform.solely_owned(v_user));
  IF cardinality(v_owned) = 0 THEN
    PERFORM platform.erase_account(v_user, p_ip, p_agent);
    RETURN;
  END IF;

  FOR c IN SELECT x.id, x.display_name, x.deletion_at, m.id AS member, app.safe_timezone(x.default_timezone) AS zone
           FROM platform.company x JOIN platform.membership m ON m.company_id = x.id AND m.user_id = v_user
           WHERE x.id = ANY (v_owned) ORDER BY x.display_name, x.id
  LOOP
    o_company := c.id; o_name := c.display_name; o_at := c.deletion_at; o_new := c.deletion_at IS NULL;
    IF o_new THEN
      o_at := now() + make_interval(days => p_days);
      UPDATE platform.company SET deletion_requested_at = now(), deletion_at = o_at, deletion_requested_by = v_user WHERE id = c.id;
      UPDATE billing.invoice SET status = 'void' WHERE company_id = c.id AND status = 'open';
      INSERT INTO audit.audit_log (company_id, actor_user_id, actor_membership_id, action, resource_type, resource_id, ip_address, user_agent)
      VALUES (c.id, v_user, c.member, 'company.deletion_planned', 'company', c.id, p_ip, left(p_agent, 300));
      DELETE FROM platform.notification WHERE company_id = c.id AND kind LIKE 'company.%';
      PERFORM platform.add_notifications(c.id, c.member, ARRAY(SELECT m.id FROM platform.membership m WHERE m.company_id = c.id),
        'company.deletion_planned', NULL, NULL, jsonb_build_object('date', to_char(o_at AT TIME ZONE c.zone, 'YYYY-MM-DD')), NULL);
    END IF;
    o_date := (o_at AT TIME ZONE c.zone)::date;
    RETURN NEXT;
  END LOOP;
END $$;

/* Ce que la suppression emporterait : une ligne par entreprise, aucune pour un compte simple. */
CREATE FUNCTION platform.preview_own_deletion() RETURNS TABLE (o_name text, o_people integer, o_keeps_invoices boolean, o_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT c.display_name, (SELECT count(*)::integer FROM hr.employee e WHERE e.company_id = c.id AND e.status <> 'archived'),
         EXISTS (SELECT 1 FROM billing.invoice i WHERE i.company_id = c.id AND i.status = 'paid'), c.deletion_at
  FROM platform.company c WHERE c.id IN (SELECT platform.solely_owned(app.current_user_id())) ORDER BY c.display_name, c.id
$$;

CREATE FUNCTION platform.own_first_name() RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT e.first_name FROM platform.membership m JOIN hr.employee e ON e.company_id = m.company_id AND e.membership_id = m.id
  WHERE m.user_id = app.current_user_id() ORDER BY m.status = 'active' DESC, m.created_at DESC LIMIT 1
$$;

/* Annule tout ce que la personne avait demandé. Renvoie le nombre d'entreprises gardées. */
CREATE FUNCTION platform.cancel_own_deletion(p_ip inet, p_agent text) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE v_user uuid := app.current_user_id(); c record; v_count integer := 0;
BEGIN
  FOR c IN SELECT x.id, m.id AS member FROM platform.company x JOIN platform.membership m ON m.company_id = x.id AND m.user_id = v_user AND m.status = 'active'
           WHERE x.deletion_requested_by = v_user AND x.deletion_at > now() AND x.status = 'active' ORDER BY x.id FOR NO KEY UPDATE OF x
  LOOP
    UPDATE platform.company SET deletion_requested_at = NULL, deletion_at = NULL, deletion_requested_by = NULL WHERE id = c.id;
    INSERT INTO audit.audit_log (company_id, actor_user_id, actor_membership_id, action, resource_type, resource_id, ip_address, user_agent)
    VALUES (c.id, v_user, c.member, 'company.deletion_cancelled', 'company', c.id, p_ip, left(p_agent, 300));
    DELETE FROM platform.notification WHERE company_id = c.id AND kind LIKE 'company.%';
    PERFORM platform.add_notifications(c.id, c.member, ARRAY(SELECT m.id FROM platform.membership m WHERE m.company_id = c.id),
      'company.deletion_cancelled', NULL, NULL, '{}'::jsonb, NULL);
    v_count := v_count + 1;
  END LOOP;
  RETURN v_count;
END $$;

-- ------------------------------------------------------------------ effacement, au jour dit
/**
 * Efface une entreprise dont la date est passée ; aucune ligne s'il n'y en a pas. Toute table portant company_id est vidée d'office : un
 * nouveau module n'a rien à ajouter ici. Tout ou rien : si une table résiste, rien n'est effacé et l'erreur la nomme.
 */
CREATE FUNCTION platform.purge_next_company()
RETURNS TABLE (o_company uuid, o_name text, o_owner uuid, o_email text, o_first_name text, o_kept_invoices boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
#variable_conflict use_column
DECLARE c platform.company%ROWTYPE; v_users uuid[]; v_tables regclass[]; v_left regclass[]; v_table regclass; v_user uuid;
BEGIN
  SELECT x.* INTO c FROM platform.company x WHERE x.deletion_at <= now() AND x.status <> 'closed' ORDER BY x.deletion_at LIMIT 1 FOR UPDATE SKIP LOCKED;
  IF NOT FOUND THEN RETURN; END IF;
  o_company := c.id; o_name := c.display_name; o_owner := c.deletion_requested_by;
  o_kept_invoices := EXISTS (SELECT 1 FROM billing.invoice i WHERE i.company_id = c.id AND i.status = 'paid');
  SELECT u.email::text, e.first_name INTO o_email, o_first_name
  FROM platform.membership m JOIN platform.user_account u ON u.id = m.user_id LEFT JOIN hr.employee e ON e.company_id = m.company_id AND e.membership_id = m.id
  WHERE m.company_id = c.id AND m.user_id = c.deletion_requested_by;
  v_users := ARRAY(SELECT m.user_id FROM platform.membership m WHERE m.company_id = c.id);

  PERFORM set_config('app.purging', 'on', true);
  v_tables := ARRAY(
    SELECT t.oid::regclass FROM pg_class t JOIN pg_namespace n ON n.oid = t.relnamespace
    JOIN pg_attribute a ON a.attrelid = t.oid AND a.attname = 'company_id' AND NOT a.attisdropped
    WHERE t.relkind = 'r' AND n.nspname IN ('platform','hr','org','iam','billing','worktime','absence','payroll','audit')
      AND (n.nspname <> 'billing' OR NOT o_kept_invoices OR t.relname = 'reminder'));
  WHILE cardinality(v_tables) > 0 LOOP
    v_left := '{}';
    FOREACH v_table IN ARRAY v_tables LOOP
      BEGIN
        EXECUTE format('DELETE FROM %s WHERE company_id = $1', v_table) USING c.id;
      EXCEPTION WHEN foreign_key_violation THEN -- une autre table s'y réfère encore : au tour suivant
        v_left := v_left || v_table;
      END;
    END LOOP;
    IF cardinality(v_left) = cardinality(v_tables) THEN RAISE EXCEPTION 'Effacement impossible, tables liées : %', v_left; END IF;
    v_tables := v_left;
  END LOOP;

  IF o_kept_invoices THEN
    UPDATE billing.subscription SET status = 'canceled', canceled_at = COALESCE(canceled_at, now()) WHERE company_id = c.id;
    UPDATE platform.company SET status = 'closed', closed_at = now() WHERE id = c.id;
  ELSE
    DELETE FROM platform.company WHERE id = c.id;
  END IF;

  -- Un compte qui n'appartient plus à aucune entreprise ne sert plus à rien ; celui du demandeur s'efface même s'il est membre ailleurs.
  FOREACH v_user IN ARRAY v_users LOOP
    IF NOT EXISTS (SELECT 1 FROM platform.membership m WHERE m.user_id = v_user) THEN
      PERFORM platform.erase_personal(v_user);
      DELETE FROM platform.user_account WHERE id = v_user;
    ELSIF v_user = c.deletion_requested_by AND NOT EXISTS (SELECT platform.solely_owned(v_user)) THEN
      PERFORM platform.erase_account(v_user, NULL, NULL);
    END IF;
  END LOOP;
  PERFORM set_config('app.purging', 'off', true);
  RETURN NEXT;
END $$;

-- ------------------------------------------------------------------ invitation après un compte effacé
-- La fiche garde son ancienne appartenance (l'historique la cite) ; la personne la retrouve avec un compte neuf et le seul rôle « employee ».
CREATE FUNCTION platform.current_member(p_membership uuid) RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT m.id FROM platform.membership m WHERE m.id = p_membership AND m.account_deleted_at IS NULL
$$;

-- Reprises telles quelles, sauf l'appartenance d'un compte effacé, qui compte comme absente, et deux identifiants rendus par la dernière.
CREATE OR REPLACE FUNCTION platform.accept_invitation(p_hash bytea, p_user uuid, p_password_hash text)
 RETURNS TABLE(o_user_id uuid, o_company_id uuid, o_membership_id uuid, o_company_name text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public'
AS $function$
DECLARE
  v_inv platform.invitation%ROWTYPE; v_user uuid; v_member uuid; v_former uuid; v_name text;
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
  SELECT e.membership_id INTO v_former FROM hr.employee e
   WHERE e.id = v_inv.employee_id AND e.company_id = v_inv.company_id
     AND platform.current_member(e.membership_id) IS NULL AND e.status <> 'archived';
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

  IF v_former IS NULL THEN
    INSERT INTO platform.membership (company_id, user_id, status, activated_at)
    VALUES (v_inv.company_id, v_user, 'active', now())
    ON CONFLICT (company_id, user_id) DO NOTHING RETURNING id INTO v_member;
  ELSIF NOT EXISTS (SELECT 1 FROM platform.membership m WHERE m.company_id = v_inv.company_id AND m.user_id = v_user) THEN
    UPDATE platform.membership SET user_id = v_user, status = 'active', activated_at = now(), deactivated_at = NULL, account_deleted_at = NULL
     WHERE id = v_former RETURNING id INTO v_member;
  END IF;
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
END $function$;

CREATE OR REPLACE FUNCTION platform.find_invitation_by_token_hash(p_hash bytea)
 RETURNS TABLE(email text, first_name text, company_name text, expires_at timestamp with time zone, user_id uuid, password_pending boolean)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public'
AS $function$
  SELECT i.email::text, e.first_name, c.display_name, i.expires_at, u.id, platform.current_member(e.membership_id) IS NOT NULL
  FROM platform.invitation i
  JOIN platform.company c ON c.id = i.company_id AND c.status = 'active'
  JOIN hr.employee e ON e.id = i.employee_id AND e.company_id = i.company_id
  LEFT JOIN platform.user_account u ON u.email = i.email
  WHERE i.token_hash = p_hash AND i.revoked_at IS NULL AND i.expires_at > now() AND e.status <> 'archived'
    AND ((i.accepted_at IS NULL AND platform.current_member(e.membership_id) IS NULL)
      OR (u.status = 'active' AND u.temporary_password_expires_at IS NOT NULL
          AND EXISTS (SELECT 1 FROM platform.membership m
                      WHERE m.id = e.membership_id AND m.user_id = u.id AND m.status = 'active')))
$function$;

DROP FUNCTION platform.accept_invitation_temporary(bytea, text, text, integer);
CREATE FUNCTION platform.accept_invitation_temporary(p_hash bytea, p_password_hash text, p_policy_version text, p_days integer)
 RETURNS TABLE(o_email text, o_expires_at timestamp with time zone, o_user_id uuid, o_company_id uuid)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public'
AS $function$
DECLARE
  v_inv platform.invitation%ROWTYPE; v_user uuid; v_member uuid; v_company uuid; v_until timestamptz := now() + make_interval(days => p_days);
BEGIN
  IF COALESCE(p_policy_version, '') = '' OR COALESCE(p_password_hash, '') = '' OR p_days NOT BETWEEN 1 AND 30 THEN
    RAISE EXCEPTION 'Paramètre manquant';
  END IF;
  -- Même ordre de verrouillage que platform.accept_invitation : fiche, puis invitation.
  SELECT platform.current_member(e.membership_id) INTO v_member FROM hr.employee e
   WHERE e.id = (SELECT i.employee_id FROM platform.invitation i WHERE i.token_hash = p_hash) FOR UPDATE;

  IF v_member IS NULL THEN
    SELECT a.o_user_id, a.o_company_id INTO v_user, v_company FROM platform.accept_invitation(p_hash, NULL, p_password_hash, p_policy_version) a;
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
  RETURN QUERY SELECT u.email::text, v_until, u.id, COALESCE(v_company, v_inv.company_id) FROM platform.user_account u WHERE u.id = v_user;
END $function$;

REVOKE ALL ON FUNCTION platform.accept_invitation_temporary(bytea, text, text, integer), app.purging(), billing.guard_deletion(), platform.solely_owned(uuid), platform.erase_personal(uuid), platform.erase_account(uuid, inet, text),
  platform.delete_own_account(integer, inet, text), platform.preview_own_deletion(), platform.own_first_name(), platform.cancel_own_deletion(inet, text), platform.purge_next_company(), platform.current_member(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION platform.accept_invitation_temporary(bytea, text, text, integer), app.purging(), platform.current_member(uuid),
  platform.delete_own_account(integer, inet, text), platform.preview_own_deletion(), platform.own_first_name(), platform.cancel_own_deletion(inet, text) TO jobly_app;
GRANT EXECUTE ON FUNCTION app.purging() TO jobly_payroll, jobly_billing, jobly_scheduler, jobly_platform_admin;
GRANT EXECUTE ON FUNCTION platform.purge_next_company() TO jobly_scheduler;
