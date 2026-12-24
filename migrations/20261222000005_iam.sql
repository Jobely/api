-- Up Migration
-- =====================================================================
-- Jobly — 005 IAM : RBAC + permissions granulaires + périmètres + règles
-- contextuelles (ABAC portée par role_permission.scope_rule).
-- Rôles système : company_id IS NULL, is_system = true, non modifiables
-- par les entreprises (elles les dupliquent en rôles personnalisés).
-- =====================================================================

CREATE TABLE iam.permission (
  code          text PRIMARY KEY CHECK (code ~ '^[a-z_]+(\.[a-z_]+)+$'),
  module        text NOT NULL,
  description   text NOT NULL,
  sensitivity   text NOT NULL DEFAULT 'normal'
                CHECK (sensitivity IN ('normal','sensitive','critical')),
  entitlement_key text            -- module d'abonnement requis (ex. 'module.payroll')
);

CREATE TABLE iam.role (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id  uuid REFERENCES platform.company(id),
  code        text NOT NULL,
  name        text NOT NULL,
  description text,
  is_system   boolean NOT NULL DEFAULT false,
  based_on_role_id uuid REFERENCES iam.role(id),
  archived_at timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now(),
  CHECK ((company_id IS NULL) = is_system)
);
CREATE UNIQUE INDEX role_code_unique ON iam.role (COALESCE(company_id, '00000000-0000-0000-0000-000000000000'::uuid), code);

-- scope_rule : comment le périmètre est déterminé
--   assignment    -> périmètre de l'attribution (role_assignment.scope_*)
--   self          -> uniquement les données de l'utilisateur lui-même
--   direct_reports-> uniquement les subordonnés directs (reporting_line)
CREATE TABLE iam.role_permission (
  role_id         uuid NOT NULL REFERENCES iam.role(id) ON DELETE CASCADE,
  permission_code text NOT NULL REFERENCES iam.permission(code),
  scope_rule      text NOT NULL DEFAULT 'assignment'
                  CHECK (scope_rule IN ('assignment','self','direct_reports')),
  PRIMARY KEY (role_id, permission_code, scope_rule)
);

CREATE TABLE iam.role_assignment (
  company_id    uuid NOT NULL REFERENCES platform.company(id),
  id            uuid NOT NULL DEFAULT gen_random_uuid(),
  membership_id uuid NOT NULL,
  role_id       uuid NOT NULL REFERENCES iam.role(id),
  scope_type    text NOT NULL DEFAULT 'company'
                CHECK (scope_type IN ('company','establishment','department','team')),
  scope_id      uuid,
  valid_from    date NOT NULL DEFAULT current_date,
  valid_to      date,
  granted_by_membership_id uuid,
  created_at    timestamptz NOT NULL DEFAULT now(),
  revoked_at    timestamptz,
  PRIMARY KEY (id),
  UNIQUE (company_id, id),
  FOREIGN KEY (company_id, membership_id) REFERENCES platform.membership(company_id, id),
  FOREIGN KEY (company_id, granted_by_membership_id) REFERENCES platform.membership(company_id, id),
  CHECK ((scope_type = 'company') = (scope_id IS NULL)),
  CHECK (valid_to IS NULL OR valid_to >= valid_from)
);
CREATE INDEX ON iam.role_assignment (company_id, membership_id) WHERE revoked_at IS NULL;

-- Exception directe, motivée et datée (le moindre privilège exige une trace).
CREATE TABLE iam.permission_grant (
  company_id      uuid NOT NULL REFERENCES platform.company(id),
  id              uuid NOT NULL DEFAULT gen_random_uuid(),
  membership_id   uuid NOT NULL,
  permission_code text NOT NULL REFERENCES iam.permission(code),
  scope_type      text NOT NULL DEFAULT 'company'
                  CHECK (scope_type IN ('company','establishment','department','team')),
  scope_id        uuid,
  reason          text NOT NULL,
  expires_at      timestamptz,
  granted_by_membership_id uuid,
  created_at      timestamptz NOT NULL DEFAULT now(),
  revoked_at      timestamptz,
  PRIMARY KEY (id),
  UNIQUE (company_id, id),
  FOREIGN KEY (company_id, membership_id) REFERENCES platform.membership(company_id, id),
  FOREIGN KEY (company_id, granted_by_membership_id) REFERENCES platform.membership(company_id, id),
  CHECK ((scope_type = 'company') = (scope_id IS NULL))
);

-- Un rôle attribué doit être système ou appartenir à la même entreprise.
CREATE FUNCTION iam.check_role_tenant() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, iam AS
$$
DECLARE v_company uuid; v_exists boolean;
BEGIN
  SELECT r.company_id, true INTO v_company, v_exists FROM iam.role r WHERE r.id = NEW.role_id;
  IF NOT COALESCE(v_exists, false) OR (v_company IS NOT NULL AND v_company <> NEW.company_id) THEN
    RAISE EXCEPTION 'Rôle inaccessible pour cette entreprise' USING ERRCODE = 'JB010';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER role_tenant_guard BEFORE INSERT OR UPDATE OF role_id, company_id ON iam.role_assignment
  FOR EACH ROW EXECUTE FUNCTION iam.check_role_tenant();

-- Toujours au moins un Company Owner actif.
CREATE FUNCTION iam.guard_last_owner() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, iam AS
$$
DECLARE v_is_owner boolean; v_others integer;
BEGIN
  SELECT (r.code = 'company_owner' AND r.is_system) INTO v_is_owner
  FROM iam.role r WHERE r.id = OLD.role_id;
  IF NOT COALESCE(v_is_owner, false) OR OLD.revoked_at IS NOT NULL THEN
    RETURN COALESCE(NEW, OLD);
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.revoked_at IS NULL
     AND (NEW.valid_to IS NULL OR NEW.valid_to >= current_date) THEN
    RETURN NEW;
  END IF;
  SELECT count(*) INTO v_others
  FROM iam.role_assignment ra JOIN iam.role r ON r.id = ra.role_id
  WHERE ra.company_id = OLD.company_id AND ra.id <> OLD.id
    AND r.code = 'company_owner' AND r.is_system
    AND ra.revoked_at IS NULL AND ra.valid_from <= current_date
    AND (ra.valid_to IS NULL OR ra.valid_to >= current_date);
  IF v_others = 0 THEN
    RAISE EXCEPTION 'Une entreprise doit conserver au moins un Company Owner actif'
      USING ERRCODE = 'JB011';
  END IF;
  RETURN COALESCE(NEW, OLD);
END $$;
CREATE TRIGGER last_owner_guard BEFORE UPDATE OR DELETE ON iam.role_assignment
  FOR EACH ROW EXECUTE FUNCTION iam.guard_last_owner();

-- Permissions effectives d'une appartenance (rôles + exceptions directes).
CREATE FUNCTION iam.effective_permissions(p_membership uuid, p_on date DEFAULT current_date)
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
  UNION ALL
  SELECT pg.permission_code, pg.scope_type, pg.scope_id, 'assignment'
  FROM platform.membership m
  JOIN iam.permission_grant pg
       ON pg.membership_id = m.id AND pg.company_id = m.company_id
  WHERE m.id = p_membership AND m.status = 'active'
    AND pg.revoked_at IS NULL
    AND (pg.expires_at IS NULL OR pg.expires_at > now())
$$;

-- Implémentation de référence de la décision d'accès (RBAC + périmètre + règle).
-- p_target_employee NULL : « possède-t-il la permission, quelle que soit la cible ? ».
CREATE FUNCTION iam.can(p_membership uuid, p_permission text,
                        p_target_employee uuid DEFAULT NULL,
                        p_on date DEFAULT current_date)
RETURNS boolean LANGUAGE plpgsql STABLE AS
$$
DECLARE
  rec record;
  v_actor_employee uuid;
  v_target_membership uuid;
BEGIN
  IF p_target_employee IS NULL THEN
    RETURN EXISTS (SELECT 1 FROM iam.effective_permissions(p_membership, p_on) ep
                   WHERE ep.permission_code = p_permission);
  END IF;

  SELECT e.id INTO v_actor_employee
  FROM hr.employee e WHERE e.membership_id = p_membership;
  SELECT e.membership_id INTO v_target_membership
  FROM hr.employee e WHERE e.id = p_target_employee;

  FOR rec IN SELECT * FROM iam.effective_permissions(p_membership, p_on) ep
             WHERE ep.permission_code = p_permission
  LOOP
    IF rec.scope_rule = 'self' THEN
      IF v_target_membership IS NOT NULL AND v_target_membership = p_membership THEN RETURN true; END IF;
    ELSIF rec.scope_rule = 'direct_reports' THEN
      IF v_actor_employee IS NOT NULL
         AND org.is_direct_manager(v_actor_employee, p_target_employee, p_on) THEN RETURN true; END IF;
    ELSE
      IF org.is_in_scope(rec.scope_type, rec.scope_id, p_target_employee, p_on) THEN RETURN true; END IF;
    END IF;
  END LOOP;
  RETURN false;
END $$;
