-- Up Migration
-- Jobly — 025 Validation des heures et responsables directs.

-- Chef d'équipe : ses subordonnés directs seulement, comme sa description. Nommer un responsable donne ce rôle
-- (src/employees) ; avec la règle « assignment », il aurait vu toutes les fiches de l'entreprise.
UPDATE iam.role_permission rp SET scope_rule = 'direct_reports'
FROM iam.role r
WHERE r.id = rp.role_id AND r.is_system AND r.code = 'team_leader'
  AND rp.permission_code IN ('employees.view','schedules.view','schedules.manage');

-- L'historique des responsables est conservé : une ligne se ferme, elle ne se supprime pas.
REVOKE DELETE ON org.reporting_line FROM jobly_app;

CREATE FUNCTION iam.is_owner(p_membership uuid) RETURNS boolean
LANGUAGE sql STABLE AS
$$
  SELECT EXISTS (
    SELECT 1 FROM iam.role_assignment ra JOIN iam.role r ON r.id = ra.role_id
    WHERE ra.membership_id = p_membership AND r.is_system AND r.code = 'company_owner'
      AND ra.revoked_at IS NULL AND ra.valid_from <= current_date
      AND (ra.valid_to IS NULL OR ra.valid_to >= current_date))
$$;

-- « Heures maintenues » : réponse à une contestation, sans changer les heures.
ALTER TABLE worktime.time_entry_event
  DROP CONSTRAINT time_entry_event_event_type_check,
  ADD CONSTRAINT time_entry_event_event_type_check CHECK (event_type IN
    ('submitted','confirmed','disputed','correction_requested','corrected','maintained','commented','closed','reopened')),
  ADD CONSTRAINT time_entry_event_maintained_reason CHECK (event_type <> 'maintained' OR comment IS NOT NULL);

-- Ajouts : rouvrir des heures confirmées en demandant une correction, maintenir des heures contestées (retour en
-- « envoyée »). Séparation des tâches : nul ne contrôle ses propres heures ni ne confirme celles qu'il a saisies,
-- sauf le propriétaire (tracé dans l'audit par l'API).
CREATE OR REPLACE FUNCTION worktime.guard_time_entry() RETURNS trigger
LANGUAGE plpgsql AS
$$
DECLARE v_emp_membership uuid; v_actor uuid;
BEGIN
  IF OLD.status = 'closed' THEN
    RAISE EXCEPTION 'Déclaration clôturée : modification interdite' USING ERRCODE = 'JB040';
  END IF;
  IF NEW.status = OLD.status THEN RETURN NEW; END IF;

  IF NOT ((OLD.status, NEW.status) IN (
      ('submitted','confirmed'),('submitted','disputed'),('submitted','correction_requested'),
      ('disputed','correction_requested'),('disputed','confirmed'),('disputed','corrected'),('disputed','submitted'),
      ('correction_requested','corrected'),
      ('corrected','confirmed'),('corrected','disputed'),('corrected','correction_requested'),
      ('confirmed','disputed'),('confirmed','correction_requested'),
      ('submitted','closed'),('confirmed','closed'),('disputed','closed'),
      ('correction_requested','closed'),('corrected','closed')))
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

  -- Validation : heures retenues, auteur et date ; effacés à la réouverture (le journal garde tout).
  IF NEW.status = 'confirmed' THEN
    NEW.validated_minutes := NEW.declared_minutes;
    NEW.confirmed_by_membership_id := COALESCE(v_actor, NEW.confirmed_by_membership_id);
    NEW.confirmed_at := now();
  ELSIF OLD.status = 'confirmed' AND NEW.status <> 'closed' THEN
    NEW.validated_minutes := NULL;
    NEW.confirmed_by_membership_id := NULL;
    NEW.confirmed_at := NULL;
  END IF;
  IF NEW.status = 'closed' THEN NEW.closed_at := COALESCE(NEW.closed_at, now()); END IF;
  RETURN NEW;
END $$;

-- L'API ne choisit que l'état ; tout le reste en découle.
REVOKE UPDATE (confirmed_by_membership_id, confirmed_at) ON worktime.time_entry FROM jobly_app;
