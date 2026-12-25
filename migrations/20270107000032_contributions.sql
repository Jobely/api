-- Up Migration
-- Jobly — 032 Paie, lot 3 : cotisations créées par l'entreprise. Jobely ne fournit ni taux ni liste.
--
-- Une cotisation est un pourcentage OU une valeur fixe, avec une part retenue au collaborateur, une part à la charge
-- de l'entreprise, ou les deux. Un changement ajoute une version qui prend effet à partir d'un mois : une paie validée
-- garde les règles qu'elle a figées. Chaque valeur est contrôlée ici aussi, en plus de l'API.

CREATE TABLE payroll.contribution (
  company_id   uuid NOT NULL REFERENCES platform.company(id),
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ended_from   date CHECK (extract(day FROM ended_from) = 1), -- premier mois où elle ne s'applique plus
  created_by_membership_id uuid NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, id),
  FOREIGN KEY (company_id, created_by_membership_id) REFERENCES platform.membership(company_id, id)
);

CREATE TABLE payroll.contribution_version (
  company_id       uuid NOT NULL,
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  contribution_id  uuid NOT NULL,
  version_no       integer NOT NULL CHECK (version_no >= 1),
  effective_from   date NOT NULL CHECK (extract(day FROM effective_from) = 1),
  -- Texte affiché tel quel, repris plus tard dans des exports : ni balise, ni guillemet, ni formule de tableur.
  name             text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 60 AND name = btrim(name) AND name !~ '[[:cntrl:]<>"`;\\]' AND name !~ '^[=+@-]'),
  mode             text NOT NULL CHECK (mode IN ('percent','fixed')),
  employee_percent numeric(6,3) CHECK (employee_percent > 0 AND employee_percent <= 100),
  employer_percent numeric(6,3) CHECK (employer_percent > 0 AND employer_percent <= 100),
  employee_minor   bigint CHECK (employee_minor > 0 AND employee_minor < 10000000000000),
  employer_minor   bigint CHECK (employer_minor > 0 AND employer_minor < 10000000000000),
  ceiling_minor    bigint CHECK (ceiling_minor > 0 AND ceiling_minor < 10000000000000),
  currency         character(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  base_types       text[] NOT NULL CHECK (cardinality(base_types) >= 1 AND array_position(base_types, NULL) IS NULL
    AND base_types <@ ARRAY['monthly_salary','hourly','daily','per_mission','fixed_contract','stipend']),
  include_bonuses  boolean NOT NULL,
  created_by_membership_id uuid NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, id),
  UNIQUE (contribution_id, version_no),
  FOREIGN KEY (company_id, contribution_id) REFERENCES payroll.contribution(company_id, id),
  FOREIGN KEY (company_id, created_by_membership_id) REFERENCES platform.membership(company_id, id),
  CONSTRAINT contribution_one_mode CHECK (
    (mode = 'percent' AND num_nonnulls(employee_percent, employer_percent) >= 1 AND num_nonnulls(employee_minor, employer_minor) = 0)
    OR (mode = 'fixed' AND num_nonnulls(employee_minor, employer_minor) >= 1 AND num_nonnulls(employee_percent, employer_percent, ceiling_minor) = 0))
);

-- Personnes à qui cette version ne s'applique pas.
CREATE TABLE payroll.contribution_exclusion (
  company_id  uuid NOT NULL,
  version_id  uuid NOT NULL,
  employee_id uuid NOT NULL,
  PRIMARY KEY (version_id, employee_id),
  FOREIGN KEY (company_id, version_id) REFERENCES payroll.contribution_version(company_id, id),
  FOREIGN KEY (company_id, employee_id) REFERENCES hr.employee(company_id, id)
);

CALL app.make_append_only('payroll.contribution_version');
CALL app.make_append_only('payroll.contribution_exclusion');
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['contribution','contribution_version','contribution_exclusion'] LOOP
    EXECUTE format('ALTER TABLE payroll.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE payroll.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON payroll.%I USING (company_id = app.current_company()) WITH CHECK (company_id = app.current_company())', t);
    EXECUTE format('GRANT SELECT, INSERT ON payroll.%I TO jobly_payroll', t);
  END LOOP;
END $$;
GRANT UPDATE (ended_from) ON payroll.contribution TO jobly_payroll;

-- Écrire exige payroll.validate sur toute l'entreprise ; un arrêt est définitif.
CREATE FUNCTION payroll.guard_contribution() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS
$$
DECLARE v_actor uuid := app.current_membership_id();
BEGIN
  IF v_actor IS NULL OR NOT iam.can_company(v_actor, 'payroll.validate') THEN
    RAISE EXCEPTION 'Cotisations : non autorisé' USING ERRCODE = 'JB065';
  END IF;
  IF TG_OP = 'UPDATE' THEN -- payroll.contribution seulement
    IF OLD.ended_from IS NOT NULL THEN
      RAISE EXCEPTION 'Cotisation arrêtée' USING ERRCODE = 'JB066';
    END IF;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION payroll.guard_contribution() FROM PUBLIC;
CREATE TRIGGER contribution_guard BEFORE INSERT OR UPDATE ON payroll.contribution
  FOR EACH ROW EXECUTE FUNCTION payroll.guard_contribution();
CREATE TRIGGER contribution_guard BEFORE INSERT ON payroll.contribution_version
  FOR EACH ROW EXECUTE FUNCTION payroll.guard_contribution();

-- Nul ne s'exclut lui-même, sauf le propriétaire. Une exclusion décidée avant par un autre est simplement reconduite.
CREATE FUNCTION payroll.guard_own_exclusion() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS
$$
DECLARE v_actor uuid := app.current_membership_id();
BEGIN
  IF v_actor IS NULL OR iam.is_owner(v_actor)
     OR NOT EXISTS (SELECT 1 FROM hr.employee e WHERE e.id = NEW.employee_id AND e.company_id = NEW.company_id AND e.membership_id = v_actor) THEN
    RETURN NEW;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM payroll.contribution_version v
    JOIN payroll.contribution_version p ON p.contribution_id = v.contribution_id AND p.version_no = v.version_no - 1
    JOIN payroll.contribution_exclusion x ON x.version_id = p.id AND x.employee_id = NEW.employee_id
    WHERE v.id = NEW.version_id AND v.company_id = NEW.company_id) THEN
    RAISE EXCEPTION 'S''exclure soi-même' USING ERRCODE = 'JB060';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION payroll.guard_own_exclusion() FROM PUBLIC;
CREATE TRIGGER own_exclusion_guard BEFORE INSERT ON payroll.contribution_exclusion
  FOR EACH ROW EXECUTE FUNCTION payroll.guard_own_exclusion();

-- Les lignes de cotisation d'une paie se modifient comme les autres.
ALTER TABLE payroll.pay_input DROP CONSTRAINT pay_input_line_key_check;
ALTER TABLE payroll.pay_input ADD CONSTRAINT pay_input_line_key_check CHECK (
  line_key ~ '^(comp|absence|overtime|extra|contrib|employer)-[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' OR line_key ~ '^adjust-20[0-9]{2}-(0[1-9]|1[0-2])$');
