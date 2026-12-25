-- Up Migration
-- Jobly — 026 Clôture mensuelle des heures.
--
-- worktime.close_month et worktime.reopen_month sont les seuls chemins : l'API n'a aucun droit d'écriture sur
-- worktime.time_period ni sur time_entry.time_period_id, et une déclaration n'est « clôturée » que rattachée
-- à une période.

-- Rouvrir touche des heures déjà arrêtées pour la paie : propriétaire seulement.
DELETE FROM iam.role_permission rp USING iam.role r
WHERE r.id = rp.role_id AND r.is_system AND r.code <> 'company_owner' AND rp.permission_code = 'attendance.reopen_period';

-- Droit valable pour toute l'entreprise ; une attribution limitée à un département ou à une équipe ne suffit pas.
CREATE FUNCTION iam.can_company(p_membership uuid, p_permission text) RETURNS boolean
LANGUAGE sql STABLE AS
$$
  SELECT EXISTS (SELECT 1 FROM iam.effective_permissions(p_membership) ep
                 WHERE ep.permission_code = p_permission AND ep.scope_type = 'company' AND ep.scope_rule = 'assignment')
$$;

ALTER TABLE worktime.time_entry
  ADD CONSTRAINT time_entry_closed_period CHECK ((status = 'closed') = (time_period_id IS NOT NULL));

-- Chaque clôture et chaque réouverture, avec leur auteur.
CREATE TABLE worktime.time_period_event (
  company_id     uuid NOT NULL,
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  time_period_id uuid NOT NULL,
  event_type     text NOT NULL CHECK (event_type IN ('closed','reopened')),
  actor_membership_id uuid NOT NULL,
  comment        text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (company_id, time_period_id) REFERENCES worktime.time_period(company_id, id),
  FOREIGN KEY (company_id, actor_membership_id) REFERENCES platform.membership(company_id, id),
  CHECK (event_type <> 'reopened' OR comment IS NOT NULL)
);
CREATE INDEX ON worktime.time_period_event (company_id, time_period_id, created_at);
CALL app.make_append_only('worktime.time_period_event');
ALTER TABLE worktime.time_period_event ENABLE ROW LEVEL SECURITY;
ALTER TABLE worktime.time_period_event FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON worktime.time_period_event
  USING (company_id = app.current_company()) WITH CHECK (company_id = app.current_company());
GRANT SELECT ON worktime.time_period_event TO jobly_app;

-- Verrou des heures de l'entreprise : partagé pour saisir ou contrôler, exclusif pour clôturer ou rouvrir.
-- À prendre AVANT de verrouiller une déclaration, sinon une clôture simultanée pourrait créer un interblocage.
CREATE FUNCTION worktime.lock_hours(p_company uuid, p_exclusive boolean DEFAULT false) RETURNS void
LANGUAGE plpgsql AS
$$
BEGIN
  IF p_exclusive THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('worktime.period:' || p_company, 0));
  ELSE
    PERFORM pg_advisory_xact_lock_shared(hashtextextended('worktime.period:' || p_company, 0));
  END IF;
END $$;

CREATE OR REPLACE FUNCTION worktime.guard_closed_period() RETURNS trigger
LANGUAGE plpgsql AS
$$
BEGIN
  PERFORM worktime.lock_hours(NEW.company_id);
  IF EXISTS (SELECT 1 FROM worktime.time_period p
             WHERE p.company_id = NEW.company_id AND p.status = 'closed'
               AND (p.period @> NEW.work_date OR (TG_OP = 'UPDATE' AND p.period @> OLD.work_date))) THEN
    RAISE EXCEPTION 'Période clôturée' USING ERRCODE = 'JB040';
  END IF;
  RETURN NEW;
END $$;

-- Changements : seules des heures confirmées se clôturent ; la réouverture les rend confirmées, comme avant.
CREATE OR REPLACE FUNCTION worktime.guard_time_entry() RETURNS trigger
LANGUAGE plpgsql AS
$$
DECLARE v_emp_membership uuid; v_actor uuid;
BEGIN
  IF OLD.status = 'closed' THEN
    -- Détacher la période est réservé à worktime.reopen_month.
    IF NEW.status = 'confirmed' AND NEW.time_period_id IS NULL THEN
      NEW.closed_at := NULL;
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'Déclaration clôturée : modification interdite' USING ERRCODE = 'JB040';
  END IF;
  IF NEW.status = OLD.status THEN RETURN NEW; END IF;

  IF NOT ((OLD.status, NEW.status) IN (
      ('submitted','confirmed'),('submitted','disputed'),('submitted','correction_requested'),
      ('disputed','correction_requested'),('disputed','confirmed'),('disputed','corrected'),('disputed','submitted'),
      ('correction_requested','corrected'),
      ('corrected','confirmed'),('corrected','disputed'),('corrected','correction_requested'),
      ('confirmed','disputed'),('confirmed','correction_requested'),('confirmed','closed')))
     OR (NEW.status = 'corrected' AND NEW.current_version_no <= OLD.current_version_no) THEN
    RAISE EXCEPTION 'Transition % -> % non autorisée', OLD.status, NEW.status
      USING ERRCODE = 'JB041';
  END IF;

  v_actor := app.current_membership_id();
  IF NEW.status IN ('confirmed','disputed','correction_requested') AND v_actor IS NOT NULL AND NOT iam.is_owner(v_actor) THEN
    SELECT e.membership_id INTO v_emp_membership FROM hr.employee e WHERE e.id = NEW.employee_id;
    IF v_actor = v_emp_membership
       OR (NEW.status = 'confirmed' AND EXISTS (
             SELECT 1 FROM worktime.time_entry_version v
             WHERE v.time_entry_id = NEW.id AND v.version_no = NEW.current_version_no AND v.submitted_by_membership_id = v_actor)) THEN
      RAISE EXCEPTION 'Nul ne contrôle ses propres heures ni ne confirme celles qu''il a saisies' USING ERRCODE = 'JB042';
    END IF;
  END IF;

  -- Validation : heures retenues, auteur et date ; effacés si la déclaration est renvoyée (le journal garde tout).
  IF NEW.status = 'confirmed' THEN
    NEW.validated_minutes := NEW.declared_minutes;
    NEW.confirmed_by_membership_id := COALESCE(v_actor, NEW.confirmed_by_membership_id);
    NEW.confirmed_at := now();
  ELSIF OLD.status = 'confirmed' AND NEW.status <> 'closed' THEN
    NEW.validated_minutes := NULL;
    NEW.confirmed_by_membership_id := NULL;
    NEW.confirmed_at := NULL;
  END IF;
  IF NEW.status = 'closed' THEN NEW.closed_at := now(); END IF;
  RETURN NEW;
END $$;

-- Un mois se clôture une fois terminé, à l'heure de l'entreprise.
CREATE FUNCTION worktime.month_ended(p_month date) RETURNS boolean
LANGUAGE sql STABLE AS
$$
  SELECT (now() AT TIME ZONE app.safe_timezone(c.default_timezone))::date >= (p_month + interval '1 month')::date
  FROM platform.company c WHERE c.id = app.current_company()
$$;

-- Clôture tout le mois, ou rien : refusée s'il reste une seule déclaration non confirmée.
CREATE FUNCTION worktime.close_month(p_month date) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS
$$
DECLARE
  v_company uuid := app.current_company();
  v_actor   uuid := app.current_membership_id();
  v_end     date := (p_month + interval '1 month')::date;
  v_id      uuid;
  v_status  text;
BEGIN
  IF p_month <> date_trunc('month', p_month)::date THEN
    RAISE EXCEPTION 'Premier jour du mois attendu' USING ERRCODE = '22023';
  END IF;
  IF NOT iam.can_company(v_actor, 'attendance.close_period') THEN
    RAISE EXCEPTION 'Clôture non autorisée' USING ERRCODE = 'JB046';
  END IF;
  IF worktime.month_ended(p_month) IS NOT TRUE THEN
    RAISE EXCEPTION 'Mois non terminé' USING ERRCODE = 'JB044';
  END IF;

  PERFORM worktime.lock_hours(v_company, true);
  INSERT INTO worktime.time_period (company_id, period) VALUES (v_company, daterange(p_month, v_end))
  ON CONFLICT DO NOTHING;
  SELECT id, status INTO STRICT v_id, v_status FROM worktime.time_period
  WHERE company_id = v_company AND period = daterange(p_month, v_end) FOR UPDATE;
  IF v_status = 'closed' THEN
    RAISE EXCEPTION 'Période clôturée' USING ERRCODE = 'JB040';
  END IF;
  IF EXISTS (SELECT 1 FROM worktime.time_entry
             WHERE company_id = v_company AND work_date >= p_month AND work_date < v_end AND status <> 'confirmed') THEN
    RAISE EXCEPTION 'Heures non confirmées' USING ERRCODE = 'JB043';
  END IF;

  WITH closed AS (
    UPDATE worktime.time_entry SET status = 'closed', time_period_id = v_id
    WHERE company_id = v_company AND work_date >= p_month AND work_date < v_end
    RETURNING id, current_version_no)
  INSERT INTO worktime.time_entry_event (company_id, time_entry_id, event_type, version_no, actor_membership_id)
  SELECT v_company, id, 'closed', current_version_no, v_actor FROM closed;
  UPDATE worktime.time_period SET status = 'closed', closed_at = now(), closed_by_membership_id = v_actor WHERE id = v_id;
  INSERT INTO worktime.time_period_event (company_id, time_period_id, event_type, actor_membership_id)
  VALUES (v_company, v_id, 'closed', v_actor);
  RETURN v_id;
END $$;

-- Rend au mois son état d'avant la clôture ; le motif reste sur la période et sur chaque déclaration.
CREATE FUNCTION worktime.reopen_month(p_month date, p_reason text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS
$$
DECLARE
  v_company uuid := app.current_company();
  v_actor   uuid := app.current_membership_id();
  v_id      uuid;
BEGIN
  IF NOT iam.can_company(v_actor, 'attendance.reopen_period') THEN
    RAISE EXCEPTION 'Réouverture non autorisée' USING ERRCODE = 'JB046';
  END IF;
  PERFORM worktime.lock_hours(v_company, true);
  UPDATE worktime.time_period SET status = 'open', closed_at = NULL, closed_by_membership_id = NULL
  WHERE company_id = v_company AND period = daterange(p_month, (p_month + interval '1 month')::date) AND status = 'closed'
  RETURNING id INTO v_id;
  IF v_id IS NULL THEN
    RAISE EXCEPTION 'Mois non clôturé' USING ERRCODE = 'JB045';
  END IF;

  WITH reopened AS (
    UPDATE worktime.time_entry SET status = 'confirmed', time_period_id = NULL
    WHERE company_id = v_company AND time_period_id = v_id
    RETURNING id, current_version_no)
  INSERT INTO worktime.time_entry_event (company_id, time_entry_id, event_type, version_no, actor_membership_id, comment)
  SELECT v_company, id, 'reopened', current_version_no, v_actor, p_reason FROM reopened;
  INSERT INTO worktime.time_period_event (company_id, time_period_id, event_type, actor_membership_id, comment)
  VALUES (v_company, v_id, 'reopened', v_actor, p_reason);
  RETURN v_id;
END $$;

REVOKE ALL ON FUNCTION worktime.close_month(date), worktime.reopen_month(date, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION worktime.close_month(date), worktime.reopen_month(date, text) TO jobly_app;
