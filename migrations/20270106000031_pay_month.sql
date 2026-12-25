-- Up Migration
-- Jobly — 031 Paie, lot 2 : préparer et valider le mois.
--
-- Tant qu'un mois n'est pas validé, l'API le recalcule à chaque lecture (heures validées, absences, rémunérations,
-- saisies). La validation fige le détail, chiffré, dans payroll.payment_obligation : il ne change plus jamais ; un
-- écart découvert ensuite est proposé sur un mois suivant.

-- Le collaborateur consulte sa propre paie une fois validée.
INSERT INTO iam.permission (code, module, sensitivity, entitlement_key, description)
VALUES ('payroll.own.view', 'payroll', 'sensitive', 'module.payroll', 'Consulter sa propre paie validée');
INSERT INTO iam.role_permission (role_id, permission_code, scope_rule)
SELECT id, 'payroll.own.view', 'self' FROM iam.role WHERE is_system AND code IN ('company_owner','employee');

-- Une période de paie = un mois civil.
ALTER TABLE payroll.pay_period
  ADD CONSTRAINT pay_period_month UNIQUE (company_id, period),
  ADD CONSTRAINT pay_period_is_month CHECK (
    lower(period) = date_trunc('month', lower(period))::date AND upper(period) = (lower(period) + interval '1 month')::date);

-- Une paie par personne et par mois. detail_enc : lignes et règles de calcul au moment de la validation.
ALTER TABLE payroll.payment_obligation
  ADD COLUMN detail_enc bytea,
  ADD COLUMN prepared_at timestamptz,
  ADD CONSTRAINT payment_obligation_month UNIQUE (pay_period_id, employee_id),
  ADD CONSTRAINT payment_obligation_prepared CHECK ((prepared_at IS NULL) = (prepared_by_membership_id IS NULL)),
  ADD CONSTRAINT payment_obligation_validated_content CHECK (
    validation_status <> 'validated' OR (amount_enc IS NOT NULL AND (pay_period_id IS NULL OR detail_enc IS NOT NULL)));

-- Saisies du mois : quantités, montants remplacés, primes, frais, avances, retenues. Chiffrées, jamais modifiées :
-- la dernière version d'une ligne l'emporte ; sans contenu, la ligne revient au calcul proposé (ou disparaît).
CREATE TABLE payroll.pay_input (
  company_id    uuid NOT NULL,
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  pay_period_id uuid NOT NULL,
  employee_id   uuid NOT NULL,
  line_key      text NOT NULL CHECK (
    line_key ~ '^(comp|absence|overtime|extra)-[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' OR line_key ~ '^adjust-20[0-9]{2}-(0[1-9]|1[0-2])$'),
  version_no    integer NOT NULL CHECK (version_no >= 1),
  data_enc      bytea,
  key_id        text,
  created_by_membership_id uuid NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (pay_period_id, employee_id, line_key, version_no),
  FOREIGN KEY (company_id, pay_period_id) REFERENCES payroll.pay_period(company_id, id),
  FOREIGN KEY (company_id, employee_id) REFERENCES hr.employee(company_id, id),
  FOREIGN KEY (company_id, created_by_membership_id) REFERENCES platform.membership(company_id, id),
  CHECK ((data_enc IS NULL) = (key_id IS NULL))
);
CALL app.make_append_only('payroll.pay_input');
ALTER TABLE payroll.pay_input ENABLE ROW LEVEL SECURITY;
ALTER TABLE payroll.pay_input FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON payroll.pay_input
  USING (company_id = app.current_company()) WITH CHECK (company_id = app.current_company());
GRANT SELECT, INSERT ON payroll.pay_input TO jobly_payroll;

-- Une seule saisie, préparation ou validation à la fois par entreprise. À prendre AVANT de verrouiller une fiche.
CREATE FUNCTION payroll.lock_payroll(p_company uuid) RETURNS void
LANGUAGE sql AS
$$ SELECT pg_advisory_xact_lock(hashtextextended('payroll:' || p_company, 0)) $$;
REVOKE ALL ON FUNCTION payroll.lock_payroll(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION payroll.lock_payroll(uuid) TO jobly_payroll;

-- Personne ne saisit pour lui-même, sauf le propriétaire : vaut aussi pour les saisies du mois.
CREATE OR REPLACE FUNCTION payroll.guard_own_compensation() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS
$$
DECLARE v_actor uuid := app.current_membership_id(); v_employee uuid;
BEGIN
  IF TG_TABLE_NAME = 'compensation_arrangement_version' THEN
    SELECT a.employee_id INTO v_employee FROM payroll.compensation_arrangement a
    WHERE a.id = NEW.arrangement_id AND a.company_id = NEW.company_id;
  ELSE
    v_employee := NEW.employee_id;
  END IF;
  IF v_actor IS NOT NULL AND NOT iam.is_owner(v_actor)
     AND EXISTS (SELECT 1 FROM hr.employee e WHERE e.id = v_employee AND e.company_id = NEW.company_id AND e.membership_id = v_actor) THEN
    RAISE EXCEPTION 'Sa propre rémunération' USING ERRCODE = 'JB060';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER own_compensation_guard BEFORE INSERT ON payroll.pay_input
  FOR EACH ROW EXECUTE FUNCTION payroll.guard_own_compensation();

CREATE FUNCTION payroll.guard_pay_input() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS
$$
BEGIN
  PERFORM payroll.lock_payroll(NEW.company_id);
  IF EXISTS (SELECT 1 FROM payroll.payment_obligation o
             WHERE o.company_id = NEW.company_id AND o.pay_period_id = NEW.pay_period_id AND o.employee_id = NEW.employee_id
               AND o.validation_status = 'validated') THEN
    RAISE EXCEPTION 'Paie validée' USING ERRCODE = 'JB062';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION payroll.guard_pay_input() FROM PUBLIC;
CREATE TRIGGER validated_guard BEFORE INSERT ON payroll.pay_input
  FOR EACH ROW EXECUTE FUNCTION payroll.guard_pay_input();

-- Remplace les codes JB040 à JB043, déjà pris par les heures, et complète les règles :
--  * préparer ou valider se fait en son nom ; valider exige payroll.validate sur toute l'entreprise ;
--  * nul ne valide sa propre paie, sauf le propriétaire ;
--  * une paie validée ne change plus, seul son statut de paiement évolue ;
--  * double validation : une autre personne valide exactement ce qui a été préparé.
CREATE OR REPLACE FUNCTION payroll.guard_obligation() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS
$$
DECLARE v_base text; v_actor uuid := app.current_membership_id(); v_four_eyes boolean;
BEGIN
  SELECT d.base_state INTO v_base
  FROM payroll.payment_status_definition d
  WHERE d.id = NEW.status_definition_id AND d.company_id = NEW.company_id;
  IF v_base IS NULL THEN
    RAISE EXCEPTION 'Statut de paiement inconnu' USING ERRCODE = 'JB064';
  END IF;
  NEW.base_state := v_base;

  IF TG_OP = 'UPDATE' AND OLD.validation_status = 'validated' THEN
    IF to_jsonb(NEW) - ARRAY['status_definition_id','base_state','updated_at']
       <> to_jsonb(OLD) - ARRAY['status_definition_id','base_state','updated_at'] THEN
      RAISE EXCEPTION 'Paie validée : non modifiable' USING ERRCODE = 'JB062';
    END IF;
  ELSE
    IF NEW.prepared_by_membership_id IS NOT NULL
       AND (TG_OP = 'INSERT' OR NEW.prepared_by_membership_id IS DISTINCT FROM OLD.prepared_by_membership_id
            OR NEW.detail_enc IS DISTINCT FROM OLD.detail_enc OR NEW.amount_enc IS DISTINCT FROM OLD.amount_enc)
       AND NEW.prepared_by_membership_id IS DISTINCT FROM v_actor THEN
      RAISE EXCEPTION 'Préparation au nom d''un autre' USING ERRCODE = 'JB065';
    END IF;
    IF NEW.validation_status = 'validated' THEN
      IF v_actor IS NULL OR NEW.validated_by_membership_id IS DISTINCT FROM v_actor OR NOT iam.can_company(v_actor, 'payroll.validate') THEN
        RAISE EXCEPTION 'Validation non autorisée' USING ERRCODE = 'JB065';
      END IF;
      IF NOT iam.is_owner(v_actor)
         AND EXISTS (SELECT 1 FROM hr.employee e WHERE e.id = NEW.employee_id AND e.company_id = NEW.company_id AND e.membership_id = v_actor) THEN
        RAISE EXCEPTION 'Sa propre paie' USING ERRCODE = 'JB060';
      END IF;
      SELECT cs.value = 'true'::jsonb INTO v_four_eyes
      FROM platform.company_setting cs WHERE cs.company_id = NEW.company_id AND cs.key = 'payroll.four_eyes';
      IF COALESCE(v_four_eyes, false)
         AND (NEW.prepared_by_membership_id IS NULL OR NEW.prepared_by_membership_id = NEW.validated_by_membership_id) THEN
        RAISE EXCEPTION 'Double validation : le validateur doit différer du préparateur' USING ERRCODE = 'JB061';
      END IF;
    END IF;
  END IF;

  IF NEW.base_state IN ('in_progress','paid','partial') AND NEW.validation_status <> 'validated' THEN
    RAISE EXCEPTION 'Le montant définitif doit être validé avant ce statut' USING ERRCODE = 'JB063';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION payroll.guard_obligation() FROM PUBLIC;

-- Personne, mois et devise d'une paie ne changent pas ; une période ne se modifie pas.
REVOKE UPDATE ON payroll.payment_obligation, payroll.pay_period FROM jobly_payroll;
GRANT UPDATE (amount_enc, detail_enc, key_id, prepared_by_membership_id, prepared_at, status_definition_id, validation_status,
              validated_by_membership_id, validated_at) ON payroll.payment_obligation TO jobly_payroll;

-- Heures supplémentaires : signalées au-delà de ce seuil ; la majoration n'est calculée que si l'entreprise la fixe.
INSERT INTO platform.company_setting (company_id, key, value)
SELECT id, 'payroll.overtime_weekly_hours', '40'::jsonb FROM platform.company ON CONFLICT DO NOTHING;
