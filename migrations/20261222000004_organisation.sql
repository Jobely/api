-- Up Migration
-- =====================================================================
-- Jobly — 004 Organisation : départements, équipes, lien hiérarchique
-- La hiérarchie (reporting_line) est organisationnelle : elle ne donne AUCUNE
-- permission par elle-même ; elle sert de condition contextuelle (iam.can).
-- =====================================================================

CREATE TABLE org.department (
  company_id         uuid NOT NULL REFERENCES platform.company(id),
  id                 uuid NOT NULL DEFAULT gen_random_uuid(),
  establishment_id   uuid,
  parent_department_id uuid,
  name               text NOT NULL,
  code               text,
  head_employee_id   uuid,
  archived_at        timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (id),
  UNIQUE (company_id, id),
  UNIQUE (company_id, code),
  FOREIGN KEY (company_id, establishment_id)   REFERENCES platform.establishment(company_id, id),
  FOREIGN KEY (company_id, parent_department_id) REFERENCES org.department(company_id, id),
  FOREIGN KEY (company_id, head_employee_id)   REFERENCES hr.employee(company_id, id)
);

ALTER TABLE hr.employee
  ADD FOREIGN KEY (company_id, primary_department_id) REFERENCES org.department(company_id, id);

CREATE TABLE org.team (
  company_id         uuid NOT NULL REFERENCES platform.company(id),
  id                 uuid NOT NULL DEFAULT gen_random_uuid(),
  department_id      uuid,
  name               text NOT NULL,
  leader_employee_id uuid,
  archived_at        timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (id),
  UNIQUE (company_id, id),
  FOREIGN KEY (company_id, department_id)      REFERENCES org.department(company_id, id),
  FOREIGN KEY (company_id, leader_employee_id) REFERENCES hr.employee(company_id, id)
);

CREATE TABLE org.team_member (
  company_id    uuid NOT NULL,
  id            uuid NOT NULL DEFAULT gen_random_uuid(),
  team_id       uuid NOT NULL,
  employee_id   uuid NOT NULL,
  valid_during  daterange NOT NULL DEFAULT daterange(current_date, NULL, '[)'),
  PRIMARY KEY (id),
  FOREIGN KEY (company_id, team_id)     REFERENCES org.team(company_id, id),
  FOREIGN KEY (company_id, employee_id) REFERENCES hr.employee(company_id, id),
  EXCLUDE USING gist (company_id WITH =, team_id WITH =, employee_id WITH =,
                      valid_during WITH &&)
);

-- Un seul supérieur direct à un instant donné ; l'historique est conservé.
CREATE TABLE org.reporting_line (
  company_id          uuid NOT NULL,
  id                  uuid NOT NULL DEFAULT gen_random_uuid(),
  employee_id         uuid NOT NULL,
  manager_employee_id uuid NOT NULL,
  valid_during        daterange NOT NULL DEFAULT daterange(current_date, NULL, '[)'),
  created_at          timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (id),
  FOREIGN KEY (company_id, employee_id)         REFERENCES hr.employee(company_id, id),
  FOREIGN KEY (company_id, manager_employee_id) REFERENCES hr.employee(company_id, id),
  CHECK (employee_id <> manager_employee_id),
  EXCLUDE USING gist (company_id WITH =, employee_id WITH =, valid_during WITH &&)
);
CREATE INDEX ON org.reporting_line (company_id, manager_employee_id);

-- Le manager est-il le supérieur direct de l'employé à cette date ?
CREATE FUNCTION org.is_direct_manager(p_manager uuid, p_employee uuid,
                                      p_on date DEFAULT current_date)
RETURNS boolean LANGUAGE sql STABLE AS
$$
  SELECT EXISTS (
    SELECT 1 FROM org.reporting_line rl
    WHERE rl.manager_employee_id = p_manager
      AND rl.employee_id = p_employee
      AND rl.valid_during @> p_on)
$$;

-- L'employé appartient-il au périmètre (entreprise, établissement, département, équipe) ?
CREATE FUNCTION org.is_in_scope(p_scope_type text, p_scope_id uuid, p_employee uuid,
                                p_on date DEFAULT current_date)
RETURNS boolean LANGUAGE sql STABLE AS
$$
  SELECT CASE p_scope_type
    WHEN 'company' THEN EXISTS (SELECT 1 FROM hr.employee e WHERE e.id = p_employee)
    WHEN 'establishment' THEN EXISTS (
      SELECT 1 FROM hr.employee e
      WHERE e.id = p_employee AND e.establishment_id = p_scope_id)
    WHEN 'department' THEN
      EXISTS (SELECT 1 FROM hr.employee e
              WHERE e.id = p_employee AND e.primary_department_id = p_scope_id)
      OR EXISTS (SELECT 1 FROM org.team_member tm
                 JOIN org.team t ON t.id = tm.team_id AND t.company_id = tm.company_id
                 WHERE tm.employee_id = p_employee AND t.department_id = p_scope_id
                   AND tm.valid_during @> p_on)
    WHEN 'team' THEN EXISTS (
      SELECT 1 FROM org.team_member tm
      WHERE tm.employee_id = p_employee AND tm.team_id = p_scope_id
        AND tm.valid_during @> p_on)
    ELSE false
  END
$$;
