-- Up Migration
-- Jobly — 045 Textes de départ dans la langue du lecteur.
--
-- Les noms fournis par Jobely (types d'absence, « Général », formules) restent enregistrés en français et se traduisent à la
-- lecture, selon app.lang. Un nom saisi ou modifié par une entreprise ne correspond plus au nom de départ : il s'affiche
-- tel quel, dans toutes les langues.

-- Langue de la requête, posée par l'API avec le reste du contexte. Sans elle : français.
CREATE FUNCTION app.current_lang() RETURNS text
LANGUAGE sql STABLE AS
$$ SELECT CASE current_setting('app.lang', true) WHEN 'en' THEN 'en' ELSE 'fr' END $$;

-- Seule liste des textes de départ. `fr` est exactement le texte enregistré.
CREATE FUNCTION app.default_text(p_key text) RETURNS TABLE (fr text, en text)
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
    ('reason.departure', 'Départ',             'Departure')       -- écrit par absence.settle_departure
  ) AS v (key, fr, en) WHERE v.key = p_key
$$;

CREATE FUNCTION app.shown_text(p_key text, p_stored text) RETURNS text
LANGUAGE sql STABLE AS
$$ SELECT COALESCE((SELECT t.en FROM app.default_text(p_key) t WHERE t.fr = p_stored AND app.current_lang() = 'en'), p_stored) $$;

-- Tous les noms sous lesquels un élément s'affiche, selon la langue du lecteur.
CREATE FUNCTION app.shown_names(p_key text, p_stored text) RETURNS text[]
LANGUAGE sql IMMUTABLE AS
$$ SELECT array_remove(ARRAY[lower(p_stored), (SELECT lower(t.en) FROM app.default_text(p_key) t WHERE t.fr = p_stored)], NULL) $$;

-- « Général » se reconnaît à son code, que l'application ne peut pas écrire.
ALTER TABLE worktime.work_category ADD COLUMN code text, ADD UNIQUE (company_id, code);
UPDATE worktime.work_category c SET code = 'general'
WHERE c.id IN (SELECT DISTINCT ON (company_id) id FROM worktime.work_category WHERE name = 'Général' ORDER BY company_id, created_at);
CREATE OR REPLACE FUNCTION worktime.seed_new_company() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS
$$ BEGIN INSERT INTO worktime.work_category (company_id, code, name) VALUES (NEW.id, 'general', 'Général'); RETURN NULL; END $$;

-- Deux éléments proposés ne portent jamais le même nom, quelle que soit la langue du lecteur. Remettre le nom de départ en
-- anglais, c'est remettre le nom de départ. Arguments : préfixe des clés, index dont l'erreur est reprise.
CREATE FUNCTION app.check_shown_name() RETURNS trigger
LANGUAGE plpgsql AS
$$
DECLARE
  v_default text;
  v_taken   boolean;
BEGIN
  SELECT t.fr INTO v_default FROM app.default_text(TG_ARGV[0] || NEW.code) t WHERE lower(t.en) = lower(NEW.name);
  IF FOUND THEN NEW.name := v_default; END IF;
  IF NOT NEW.is_active THEN RETURN NEW; END IF;
  -- Même code : le même élément. Deux noms saisis identiques : déjà refusés par l'index.
  EXECUTE format('SELECT EXISTS (SELECT 1 FROM %I.%I x WHERE x.company_id = $1 AND x.is_active AND x.code IS DISTINCT FROM $2
                    AND app.shown_names($3 || x.code, x.name) && app.shown_names($3 || $2, $4))', TG_TABLE_SCHEMA, TG_TABLE_NAME)
  INTO v_taken USING NEW.company_id, NEW.code, TG_ARGV[0], NEW.name;
  IF v_taken THEN RAISE unique_violation USING MESSAGE = 'Nom déjà pris', CONSTRAINT = TG_ARGV[1]; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER leave_type_shown_name BEFORE INSERT OR UPDATE OF name, is_active ON absence.leave_type
  FOR EACH ROW EXECUTE FUNCTION app.check_shown_name('leave.', 'leave_type_active_name');
CREATE TRIGGER work_category_shown_name BEFORE INSERT OR UPDATE OF name, is_active ON worktime.work_category
  FOR EACH ROW EXECUTE FUNCTION app.check_shown_name('work.', 'work_category_active_name');
