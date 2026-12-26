-- Up Migration
-- Jobly — 044 Catégories de travail : créées par l'entreprise, choisies par chacun au moment de déclarer ses heures.
--
-- Une catégorie se renomme ou se désactive, elle ne se supprime pas. Chaque version d'une déclaration garde le nom des
-- catégories tel qu'il était : renommer une catégorie ne réécrit jamais l'historique.

CREATE TABLE worktime.work_category (
  company_id uuid NOT NULL REFERENCES platform.company(id),
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name       text NOT NULL CHECK (name = btrim(name) AND length(name) BETWEEN 1 AND 60),
  is_active  boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, id)
);
CREATE UNIQUE INDEX work_category_active_name ON worktime.work_category (company_id, lower(name)) WHERE is_active;
ALTER TABLE worktime.work_category ENABLE ROW LEVEL SECURITY;
ALTER TABLE worktime.work_category FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON worktime.work_category
  USING (company_id = app.current_company()) WITH CHECK (company_id = app.current_company());
CREATE TRIGGER set_updated_at BEFORE UPDATE ON worktime.work_category FOR EACH ROW EXECUTE FUNCTION app.set_updated_at();

-- Point de départ de chaque entreprise, en attendant ses propres catégories.
CREATE FUNCTION worktime.seed_new_company() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS
$$ BEGIN INSERT INTO worktime.work_category (company_id, name) VALUES (NEW.id, 'Général'); RETURN NULL; END $$;
CREATE TRIGGER company_seed_work_category AFTER INSERT ON platform.company
  FOR EACH ROW EXECUTE FUNCTION worktime.seed_new_company();
INSERT INTO worktime.work_category (company_id, name) SELECT id, 'Général' FROM platform.company;

ALTER TABLE worktime.time_entry_version
  ADD COLUMN category_ids   uuid[] NOT NULL DEFAULT '{}',
  ADD COLUMN category_names text[] NOT NULL DEFAULT '{}',   -- écrits par la base, dans le même ordre
  ADD CONSTRAINT time_entry_version_categories CHECK (
    cardinality(category_ids) <= 3 AND cardinality(category_names) = cardinality(category_ids));

-- Catégories proposées par l'entreprise, sans doublon. Une catégorie désactivée depuis reste permise si la version
-- précédente la portait : corriger une heure n'oblige pas à la changer.
CREATE FUNCTION worktime.name_categories() RETURNS trigger
LANGUAGE plpgsql AS
$$
DECLARE v_found integer;
BEGIN
  SELECT COALESCE(array_agg(c.name ORDER BY p.pos), '{}'), count(DISTINCT c.id) INTO NEW.category_names, v_found
  FROM unnest(NEW.category_ids) WITH ORDINALITY AS p (id, pos)
  JOIN worktime.work_category c ON c.company_id = NEW.company_id AND c.id = p.id
  WHERE c.is_active OR EXISTS (
    SELECT 1 FROM worktime.time_entry_version v
    WHERE v.time_entry_id = NEW.time_entry_id AND v.version_no = NEW.version_no - 1 AND c.id = ANY (v.category_ids));
  IF v_found <> cardinality(NEW.category_ids) THEN
    RAISE EXCEPTION 'Catégorie de travail inconnue ou désactivée' USING ERRCODE = 'JB047';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER time_entry_version_name_categories BEFORE INSERT ON worktime.time_entry_version
  FOR EACH ROW EXECUTE FUNCTION worktime.name_categories();

REVOKE ALL ON worktime.work_category FROM PUBLIC, jobly_app, jobly_payroll;
GRANT SELECT, INSERT (company_id, name), UPDATE (name, is_active) ON worktime.work_category TO jobly_app;
REVOKE ALL ON FUNCTION worktime.seed_new_company() FROM PUBLIC;
