-- Up Migration
-- Jobly — 033 Paie, lot 4 : versements.
--
-- Jobely ne verse rien : l'entreprise note ici ce qu'elle a payé elle-même. Un versement n'est ni modifié ni supprimé ;
-- une erreur s'annule avec un motif. Montant, référence et motif sont chiffrés par l'API. Le statut de la paie
-- (à payer, partiel, effectué) découle des versements non annulés.

CREATE TABLE payroll.payout (
  company_id    uuid NOT NULL,
  id            uuid PRIMARY KEY, -- choisi par l'API : il lie le contenu chiffré à sa ligne
  obligation_id uuid NOT NULL,
  paid_on       date NOT NULL,
  method        text NOT NULL CHECK (method IN ('cash','bank_transfer','mobile_money','cheque','other')),
  data_enc      bytea NOT NULL,
  key_id        text NOT NULL,
  created_by_membership_id uuid NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, id),
  FOREIGN KEY (company_id, obligation_id) REFERENCES payroll.payment_obligation(company_id, id),
  FOREIGN KEY (company_id, created_by_membership_id) REFERENCES platform.membership(company_id, id)
);
CREATE INDEX ON payroll.payout (company_id, obligation_id);

CREATE TABLE payroll.payout_cancellation (
  company_id uuid NOT NULL,
  payout_id  uuid PRIMARY KEY,
  data_enc   bytea NOT NULL, -- motif
  key_id     text NOT NULL,
  created_by_membership_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (company_id, payout_id) REFERENCES payroll.payout(company_id, id),
  FOREIGN KEY (company_id, created_by_membership_id) REFERENCES platform.membership(company_id, id)
);

CALL app.make_append_only('payroll.payout');
CALL app.make_append_only('payroll.payout_cancellation');
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['payout','payout_cancellation'] LOOP
    EXECUTE format('ALTER TABLE payroll.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE payroll.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON payroll.%I USING (company_id = app.current_company()) WITH CHECK (company_id = app.current_company())', t);
    EXECUTE format('GRANT SELECT, INSERT ON payroll.%I TO jobly_payroll', t);
  END LOOP;
END $$;

-- Noter ou annuler un versement : en son nom, avec le droit de suivi sur toute l'entreprise, sur une paie validée,
-- et jamais pour sa propre paie, sauf le propriétaire.
CREATE FUNCTION payroll.guard_payout() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS
$$
DECLARE v_actor uuid := app.current_membership_id(); v_obligation uuid; v_employee uuid; v_status text;
BEGIN
  IF v_actor IS NULL OR NEW.created_by_membership_id IS DISTINCT FROM v_actor OR NOT iam.can_company(v_actor, 'payments.track.update') THEN
    RAISE EXCEPTION 'Suivi des versements non autorisé' USING ERRCODE = 'JB065';
  END IF;
  PERFORM payroll.lock_payroll(NEW.company_id);
  IF TG_TABLE_NAME = 'payout' THEN
    v_obligation := NEW.obligation_id;
  ELSE
    SELECT p.obligation_id INTO v_obligation FROM payroll.payout p WHERE p.id = NEW.payout_id AND p.company_id = NEW.company_id;
  END IF;
  SELECT o.employee_id, o.validation_status INTO v_employee, v_status
  FROM payroll.payment_obligation o WHERE o.id = v_obligation AND o.company_id = NEW.company_id;
  IF v_status IS DISTINCT FROM 'validated' THEN
    RAISE EXCEPTION 'Paie non validée' USING ERRCODE = 'JB067';
  END IF;
  IF NOT iam.is_owner(v_actor)
     AND EXISTS (SELECT 1 FROM hr.employee e WHERE e.id = v_employee AND e.company_id = NEW.company_id AND e.membership_id = v_actor) THEN
    RAISE EXCEPTION 'Sa propre paie' USING ERRCODE = 'JB060';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION payroll.guard_payout() FROM PUBLIC;
CREATE TRIGGER payout_guard BEFORE INSERT ON payroll.payout FOR EACH ROW EXECUTE FUNCTION payroll.guard_payout();
CREATE TRIGGER payout_guard BEFORE INSERT ON payroll.payout_cancellation FOR EACH ROW EXECUTE FUNCTION payroll.guard_payout();
