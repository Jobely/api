-- Up Migration
-- Jobly — 046 Groupes, chefs d'équipe et types de responsabilité.
--
-- Un chef d'équipe porte une responsabilité, donnée à une ou plusieurs personnes sur un ou plusieurs groupes. Les groupes
-- remplacent le responsable direct (org.reporting_line, désormais fermée et gardée comme historique).
-- L'entreprise ajoute ses propres types de responsabilité, avec des droits à cocher, et désactive ceux qu'elle n'utilise pas :
-- les droits s'arrêtent aussitôt et reviennent si le type est réactivé. Le propriétaire garde toujours les siens.

-- ------------------------------------------------------------------ groupes
ALTER TABLE org.team
  DROP COLUMN leader_employee_id,                       -- les chefs d'équipe sont des attributions (iam.role_assignment)
  ADD CONSTRAINT team_name_length CHECK (name = btrim(name) AND length(name) BETWEEN 1 AND 60);
CREATE UNIQUE INDEX team_active_name ON org.team (company_id, lower(name)) WHERE archived_at IS NULL;
CREATE INDEX ON org.team_member (company_id, employee_id);

-- Un groupe se ferme, une appartenance aussi : rien ne se supprime.
REVOKE ALL ON org.team, org.team_member FROM jobly_app;
GRANT SELECT, INSERT (company_id, name), UPDATE (name, archived_at) ON org.team TO jobly_app;
GRANT SELECT, INSERT (company_id, team_id, employee_id), UPDATE (valid_during) ON org.team_member TO jobly_app;

-- ------------------------------------------------------------------ noms des responsabilités
CREATE OR REPLACE FUNCTION app.default_text(p_key text) RETURNS TABLE (fr text, en text)
LANGUAGE sql IMMUTABLE AS
$$
  SELECT v.fr, v.en FROM (VALUES
    ('leave.paid',       'Congé payé',         'Paid leave'),
    ('leave.permission', 'Permission',         'Short leave'),
    ('leave.sick',       'Maladie',            'Sick leave'),
    ('leave.family',     'Événement familial', 'Family event'),
    ('leave.unpaid',     'Congé sans solde',   'Unpaid leave'),
    ('leave.maternity',  'Maternité',          'Maternity leave'),
    ('leave.paternity',  'Paternité',          'Paternity leave'),
    ('work.general',     'Général',            'General'),
    ('plan.starter',     'Basique',            'Basic'),
    ('plan.enterprise',  'Sur mesure',         'Custom'),
    ('reason.departure', 'Départ',             'Departure'),      -- écrit par absence.settle_departure
    ('role.company_owner',      'Propriétaire',               'Owner'),
    ('role.company_admin',      'Administrateur',             'Administrator'),
    ('role.hr_manager',         'Responsable RH',             'HR manager'),
    ('role.payroll_manager',    'Responsable paie',           'Payroll manager'),
    ('role.finance_manager',    'Responsable finance',        'Finance manager'),
    ('role.department_manager', 'Responsable de département', 'Department manager'),
    ('role.team_leader',        'Chef d''équipe',             'Team leader'),
    ('role.employee',           'Collaborateur',              'Employee')
  ) AS v (key, fr, en) WHERE v.key = p_key
$$;
UPDATE iam.role r SET name = (SELECT t.fr FROM app.default_text('role.' || r.code) t) WHERE r.is_system;

-- ------------------------------------------------------------------ types créés par l'entreprise
-- Seuls droits qu'une entreprise peut cocher : jamais les salaires, la paie, l'abonnement ni les responsabilités elles-mêmes.
-- company_wide : n'a de sens que pour toute l'entreprise, donc jamais sur un groupe.
CREATE FUNCTION iam.tickable_rights() RETURNS TABLE (right_code text, permission_code text, company_wide boolean)
LANGUAGE sql IMMUTABLE AS
$$
  SELECT * FROM (VALUES
    ('hours',      'attendance.view',    false),
    ('hours',      'attendance.review',  false),
    ('hours',      'attendance.contest', false),
    ('hours',      'attendance.approve', false),
    ('leave',      'leave.view',         false),
    ('leave',      'leave.review',       false),
    ('employees',  'employees.view',     false),
    ('activities', 'projects.manage',    true),
    ('invite',     'employees.create',   true)
  ) AS v (right_code, permission_code, company_wide)
$$;

ALTER TABLE iam.role ADD CONSTRAINT role_company_name_length
  CHECK (company_id IS NULL OR (name = btrim(name) AND length(name) BETWEEN 1 AND 60));
CREATE UNIQUE INDEX role_company_name ON iam.role (company_id, lower(name)) WHERE company_id IS NOT NULL;

-- Code tiré de l'identifiant, et jamais le nom d'un type fourni par Jobely, quelle que soit la langue du lecteur.
CREATE FUNCTION iam.check_company_role() RETURNS trigger
LANGUAGE plpgsql AS
$$
BEGIN
  IF NEW.company_id IS NULL THEN RETURN NEW; END IF;
  NEW.code := 'c_' || replace(NEW.id::text, '-', '');
  IF EXISTS (SELECT 1 FROM iam.role r WHERE r.is_system AND lower(NEW.name) = ANY (app.shown_names('role.' || r.code, r.name))) THEN
    RAISE unique_violation USING MESSAGE = 'Nom déjà pris', CONSTRAINT = 'role_company_name';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER company_role_guard BEFORE INSERT OR UPDATE ON iam.role
  FOR EACH ROW EXECUTE FUNCTION iam.check_company_role();

CREATE FUNCTION iam.check_company_role_permission() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS
$$
DECLARE v_wide boolean;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM iam.role r WHERE r.id = NEW.role_id AND r.company_id IS NOT NULL) THEN RETURN NEW; END IF;
  SELECT t.company_wide INTO v_wide FROM iam.tickable_rights() t WHERE t.permission_code = NEW.permission_code;
  IF v_wide IS NULL OR NEW.scope_rule <> 'assignment' THEN
    RAISE EXCEPTION 'Droit réservé' USING ERRCODE = 'JB012';
  END IF;
  IF v_wide AND EXISTS (SELECT 1 FROM iam.role_assignment a WHERE a.role_id = NEW.role_id AND a.scope_type = 'team' AND a.revoked_at IS NULL) THEN
    RAISE EXCEPTION 'Ce droit vaut pour toute l''entreprise' USING ERRCODE = 'JB014';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER company_role_permission_guard BEFORE INSERT OR UPDATE ON iam.role_permission
  FOR EACH ROW EXECUTE FUNCTION iam.check_company_role_permission();

REVOKE ALL ON iam.role, iam.role_permission FROM jobly_app;
GRANT SELECT, INSERT (id, company_id, name), UPDATE (name) ON iam.role TO jobly_app;
GRANT SELECT, INSERT, DELETE ON iam.role_permission TO jobly_app;
ALTER TABLE iam.role ALTER COLUMN code SET DEFAULT '';  -- remplacé par iam.check_company_role

-- ------------------------------------------------------------------ types désactivés par une entreprise
-- Les attributions restent : elles reprennent effet à la réactivation.
CREATE TABLE iam.disabled_role (
  company_id  uuid NOT NULL REFERENCES platform.company(id),
  role_id     uuid NOT NULL REFERENCES iam.role(id),
  disabled_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, role_id)
);
ALTER TABLE iam.disabled_role ENABLE ROW LEVEL SECURITY;
ALTER TABLE iam.disabled_role FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON iam.disabled_role
  USING (company_id = app.current_company()) WITH CHECK (company_id = app.current_company());
REVOKE ALL ON iam.disabled_role FROM PUBLIC, jobly_app, jobly_payroll;
GRANT SELECT, INSERT (company_id, role_id), DELETE ON iam.disabled_role TO jobly_app;

-- Propriétaire, administrateur et collaborateur ne se désactivent pas.
CREATE FUNCTION iam.check_disabled_role() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS
$$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM iam.role r WHERE r.id = NEW.role_id AND (r.company_id = NEW.company_id
                   OR (r.is_system AND r.code IN ('team_leader','hr_manager','payroll_manager','finance_manager')))) THEN
    RAISE EXCEPTION 'Rôle inaccessible pour cette entreprise' USING ERRCODE = 'JB010';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER disabled_role_guard BEFORE INSERT OR UPDATE ON iam.disabled_role
  FOR EACH ROW EXECUTE FUNCTION iam.check_disabled_role();

CREATE OR REPLACE FUNCTION iam.effective_permissions(p_membership uuid, p_on date DEFAULT current_date)
RETURNS TABLE (permission_code text, scope_type text, scope_id uuid, scope_rule text)
LANGUAGE sql STABLE AS
$$
  SELECT rp.permission_code, ra.scope_type, ra.scope_id, rp.scope_rule
  FROM platform.membership m
  JOIN iam.role_assignment ra
       ON ra.membership_id = m.id AND ra.company_id = m.company_id
  JOIN iam.role r  ON r.id = ra.role_id AND r.archived_at IS NULL
  JOIN iam.role_permission rp ON rp.role_id = r.id
  WHERE m.id = p_membership AND m.status = 'active'
    AND ra.revoked_at IS NULL AND ra.valid_from <= p_on
    AND (ra.valid_to IS NULL OR ra.valid_to >= p_on)
    AND NOT EXISTS (SELECT 1 FROM iam.disabled_role d WHERE d.company_id = ra.company_id AND d.role_id = ra.role_id)
  UNION ALL
  SELECT pg.permission_code, pg.scope_type, pg.scope_id, 'assignment'
  FROM platform.membership m
  JOIN iam.permission_grant pg
       ON pg.membership_id = m.id AND pg.company_id = m.company_id
  WHERE m.id = p_membership AND m.status = 'active'
    AND pg.revoked_at IS NULL
    AND (pg.expires_at IS NULL OR pg.expires_at > now())
$$;

-- ------------------------------------------------------------------ étendue d'une responsabilité
-- Chef d'équipe : toujours sur un groupe. RH, paie, finance : jamais. Type de l'entreprise : l'un ou l'autre, sauf si un de ses
-- droits ne vaut que pour toute l'entreprise.
CREATE FUNCTION iam.check_assignment_scope() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS
$$
DECLARE v_system boolean; v_leader boolean;
BEGIN
  IF NEW.revoked_at IS NOT NULL THEN RETURN NEW; END IF;
  SELECT r.is_system, r.is_system AND r.code = 'team_leader' INTO v_system, v_leader FROM iam.role r WHERE r.id = NEW.role_id;
  IF NEW.scope_type <> 'team' THEN
    IF v_leader THEN RAISE EXCEPTION 'Un chef d''équipe a besoin d''un groupe' USING ERRCODE = 'JB013'; END IF;
    RETURN NEW;
  END IF;
  IF v_system AND NOT v_leader
     OR NOT EXISTS (SELECT 1 FROM org.team t WHERE t.id = NEW.scope_id AND t.company_id = NEW.company_id AND t.archived_at IS NULL) THEN
    RAISE EXCEPTION 'Cette responsabilité ne se donne pas sur ce groupe' USING ERRCODE = 'JB013';
  END IF;
  IF EXISTS (SELECT 1 FROM iam.role_permission rp JOIN iam.tickable_rights() t ON t.permission_code = rp.permission_code
             WHERE rp.role_id = NEW.role_id AND t.company_wide) THEN
    RAISE EXCEPTION 'Ce droit vaut pour toute l''entreprise' USING ERRCODE = 'JB014';
  END IF;
  RETURN NEW;
END $$;

-- ------------------------------------------------------------------ reprise des responsables directs
-- Chaque responsable devient chef d'un groupe formé de ses collaborateurs directs : mêmes personnes, mêmes droits.
DO $$
DECLARE m record; v_team uuid; v_base text; v_name text; v_n integer;
BEGIN
  FOR m IN
    SELECT l.company_id, l.manager_employee_id, e.membership_id, btrim(concat_ws(' ', e.first_name, e.last_name)) AS person
    FROM org.reporting_line l JOIN hr.employee e ON e.id = l.manager_employee_id
    WHERE l.valid_during @> current_date
    GROUP BY l.company_id, l.manager_employee_id, e.membership_id, e.first_name, e.last_name
    ORDER BY l.company_id, person, l.manager_employee_id
  LOOP
    v_base := btrim(left('Équipe de ' || m.person, 55));
    v_name := v_base;
    v_n := 1;
    WHILE EXISTS (SELECT 1 FROM org.team t WHERE t.company_id = m.company_id AND lower(t.name) = lower(v_name) AND t.archived_at IS NULL) LOOP
      v_n := v_n + 1;
      v_name := v_base || ' ' || v_n;
    END LOOP;
    INSERT INTO org.team (company_id, name) VALUES (m.company_id, v_name) RETURNING id INTO v_team;
    INSERT INTO org.team_member (company_id, team_id, employee_id)
    SELECT m.company_id, v_team, l.employee_id FROM org.reporting_line l JOIN hr.employee e ON e.id = l.employee_id AND e.status <> 'archived'
    WHERE l.company_id = m.company_id AND l.manager_employee_id = m.manager_employee_id AND l.valid_during @> current_date;
    -- Seulement ceux qui avaient le rôle : la reprise ne donne aucun droit nouveau.
    INSERT INTO iam.role_assignment (company_id, membership_id, role_id, scope_type, scope_id, granted_by_membership_id, created_at)
    SELECT DISTINCT ON (a.role_id) a.company_id, a.membership_id, a.role_id, 'team', v_team, a.granted_by_membership_id, a.created_at
    FROM iam.role_assignment a JOIN iam.role r ON r.id = a.role_id AND r.is_system AND r.code = 'team_leader'
    WHERE a.company_id = m.company_id AND a.membership_id = m.membership_id AND a.revoked_at IS NULL AND a.scope_type <> 'team'
    ORDER BY a.role_id, a.created_at;
  END LOOP;
END $$;

UPDATE iam.role_assignment a SET revoked_at = now() FROM iam.role r
WHERE r.id = a.role_id AND r.is_system AND r.code = 'team_leader' AND a.scope_type <> 'team' AND a.revoked_at IS NULL;
UPDATE org.reporting_line SET valid_during = daterange(lower(valid_during), current_date) WHERE valid_during @> current_date;
REVOKE INSERT, UPDATE ON org.reporting_line FROM jobly_app;

CREATE TRIGGER assignment_scope_guard BEFORE INSERT OR UPDATE OF role_id, scope_type, scope_id, revoked_at ON iam.role_assignment
  FOR EACH ROW EXECUTE FUNCTION iam.check_assignment_scope();

-- Le chef d'équipe voit et contrôle les personnes de ses groupes : la règle « subordonnés directs » n'existe plus.
UPDATE iam.role_permission SET scope_rule = 'assignment' WHERE scope_rule = 'direct_reports';
ALTER TABLE iam.role_permission DROP CONSTRAINT role_permission_scope_rule_check,
  ADD CONSTRAINT role_permission_scope_rule_check CHECK (scope_rule IN ('assignment','self'));
UPDATE iam.role SET description = 'Chef d''équipe (personnes de ses groupes)' WHERE is_system AND code = 'team_leader';

CREATE OR REPLACE FUNCTION iam.can(p_membership uuid, p_permission text,
                                   p_target_employee uuid DEFAULT NULL,
                                   p_on date DEFAULT current_date)
RETURNS boolean LANGUAGE plpgsql STABLE AS
$$
DECLARE
  rec record;
  v_target_membership uuid;
BEGIN
  IF p_target_employee IS NULL THEN
    RETURN EXISTS (SELECT 1 FROM iam.effective_permissions(p_membership, p_on) ep
                   WHERE ep.permission_code = p_permission);
  END IF;

  SELECT e.membership_id INTO v_target_membership
  FROM hr.employee e WHERE e.id = p_target_employee;

  FOR rec IN SELECT * FROM iam.effective_permissions(p_membership, p_on) ep
             WHERE ep.permission_code = p_permission
  LOOP
    IF rec.scope_rule = 'self' THEN
      IF v_target_membership IS NOT NULL AND v_target_membership = p_membership THEN RETURN true; END IF;
    ELSE
      IF org.is_in_scope(rec.scope_type, rec.scope_id, p_target_employee, p_on) THEN RETURN true; END IF;
    END IF;
  END LOOP;
  RETURN false;
END $$;
DROP FUNCTION org.is_direct_manager(uuid, uuid, date);

-- ------------------------------------------------------------------ qui prévenir
-- Ceux qui ont ce droit sur un groupe de la personne (chefs d'équipe) ; à défaut, tous ceux qui l'ont.
-- Ni l'intéressé, ni p_author : celui qui saisit pour un autre ne valide pas sa propre saisie.
CREATE OR REPLACE FUNCTION platform.reviewers_for(p_company uuid, p_author uuid, p_employee uuid, p_permission text) RETURNS uuid[]
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS
$$
DECLARE v_self uuid; v_near uuid[];
BEGIN
  SELECT e.membership_id INTO v_self FROM hr.employee e WHERE e.company_id = p_company AND e.id = p_employee;
  IF NOT FOUND THEN RETURN '{}'; END IF;
  v_near := ARRAY(
    SELECT DISTINCT a.membership_id
    FROM org.team_member tm
    JOIN iam.role_assignment a ON a.company_id = tm.company_id AND a.scope_type = 'team' AND a.scope_id = tm.team_id AND a.revoked_at IS NULL
    WHERE tm.company_id = p_company AND tm.employee_id = p_employee AND tm.valid_during @> current_date
      AND a.membership_id IS DISTINCT FROM v_self AND a.membership_id IS DISTINCT FROM p_author
      AND EXISTS (SELECT 1 FROM iam.effective_permissions(a.membership_id) ep
                  WHERE ep.permission_code = p_permission AND ep.scope_type = 'team' AND ep.scope_id = tm.team_id));
  IF cardinality(v_near) > 0 THEN RETURN v_near; END IF;
  RETURN ARRAY(SELECT m.id FROM platform.membership m
               WHERE m.company_id = p_company AND m.status = 'active' AND m.id IS DISTINCT FROM v_self AND m.id IS DISTINCT FROM p_author
                 AND iam.can(m.id, p_permission, p_employee));
END $$;

REVOKE ALL ON FUNCTION iam.check_company_role_permission(), iam.check_disabled_role(), iam.check_assignment_scope() FROM PUBLIC;
