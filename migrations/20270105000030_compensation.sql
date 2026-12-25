-- Up Migration
-- Jobly — 030 Paie, lot 1 : qui a accès, et rémunération de chacun.
--
-- Une rémunération n'est jamais modifiée : chaque changement ajoute une version, avec sa date d'effet.
-- Les montants et les motifs sont chiffrés par l'API (parameters_enc) ; la base ne les voit jamais.

-- La paie fait partie de toutes les formules ; l'espace admin peut la retirer d'une formule.
UPDATE billing.entitlement_definition SET default_value = 'true'::jsonb WHERE key = 'module.payroll';

-- Mot de passe redemandé avant une action sensible (salaire, validation d'un mois).
ALTER TABLE platform.device_session ADD COLUMN password_confirmed_at timestamptz;

-- Payé à la journée : comme à la mission, le nombre de jours est saisi chaque mois, sans compter les heures.
ALTER TABLE payroll.compensation_arrangement
  DROP CONSTRAINT compensation_arrangement_compensation_type_check,
  ADD CONSTRAINT compensation_arrangement_compensation_type_check CHECK (compensation_type IN
    ('hourly','monthly_salary','fixed_contract','per_mission','daily','stipend','volunteer','custom')),
  ALTER COLUMN label DROP NOT NULL,
  ADD COLUMN ended_on date,   -- dernier jour compris ; la veille du début : saisie par erreur
  ADD CONSTRAINT compensation_arrangement_label CHECK (label IS NULL OR char_length(label) BETWEEN 1 AND 80),
  ADD CONSTRAINT compensation_arrangement_ended CHECK ((status = 'ended') = (ended_on IS NOT NULL));

-- Des périodes sans chevauchement et jamais modifiables interdisaient tout changement de salaire : une version
-- s'applique désormais de sa date d'effet jusqu'à la suivante. À date égale, la dernière saisie l'emporte.
ALTER TABLE payroll.compensation_arrangement_version
  DROP COLUMN valid_during,
  DROP COLUMN reason,          -- chiffré avec le montant : un motif cite souvent le salaire
  ADD COLUMN effective_from date NOT NULL,
  ADD COLUMN version_no integer NOT NULL CHECK (version_no >= 1),
  ADD UNIQUE (arrangement_id, version_no);

-- Personne ne fixe sa propre rémunération, sauf le propriétaire (tracé dans l'audit).
CREATE FUNCTION payroll.guard_own_compensation() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS
$$
DECLARE v_actor uuid := app.current_membership_id(); v_employee uuid;
BEGIN
  IF TG_TABLE_NAME = 'compensation_arrangement' THEN
    v_employee := NEW.employee_id;
  ELSE
    SELECT a.employee_id INTO v_employee FROM payroll.compensation_arrangement a
    WHERE a.id = NEW.arrangement_id AND a.company_id = NEW.company_id;
  END IF;
  IF v_actor IS NOT NULL AND NOT iam.is_owner(v_actor)
     AND EXISTS (SELECT 1 FROM hr.employee e WHERE e.id = v_employee AND e.company_id = NEW.company_id AND e.membership_id = v_actor) THEN
    RAISE EXCEPTION 'Sa propre rémunération' USING ERRCODE = 'JB060';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION payroll.guard_own_compensation() FROM PUBLIC;
CREATE TRIGGER own_compensation_guard BEFORE INSERT OR UPDATE ON payroll.compensation_arrangement
  FOR EACH ROW EXECUTE FUNCTION payroll.guard_own_compensation();
CREATE TRIGGER own_compensation_guard BEFORE INSERT ON payroll.compensation_arrangement_version
  FOR EACH ROW EXECUTE FUNCTION payroll.guard_own_compensation();

-- Une rémunération ne change ni de personne, ni de nature, ni de devise : on l'arrête et on en crée une autre.
REVOKE UPDATE ON payroll.compensation_arrangement FROM jobly_payroll;
GRANT UPDATE (status, ended_on) ON payroll.compensation_arrangement TO jobly_payroll;
