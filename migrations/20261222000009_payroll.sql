-- Up Migration
-- =====================================================================
-- Jobly — 009 Payroll : rémunération, estimations, suivi des paiements
-- Jobly NE PAIE PAS : il (1) décrit des modes de rémunération flexibles,
-- (2) calcule des ESTIMATIONS indicatives, (3) suit l'état des paiements.
-- Le montant définitif est validé par la finance ; un paiement ne peut être
-- marqué en cours / effectué / partiel que si ce montant est validé.
-- Accessible au seul rôle jobly_payroll (SET LOCAL ROLE par le module Paie).
-- Tous les montants sont chiffrés au niveau applicatif (*_enc) : la base ne
-- les voit jamais en clair.
-- États de paiement de base (snake_case) : not_due, pending, in_progress,
-- paid, partial, failed, on_hold, cancelled.
-- =====================================================================

-- Un collaborateur peut cumuler plusieurs arrangements (ex. salaire + mission).
CREATE TABLE payroll.compensation_arrangement (
  company_id        uuid NOT NULL REFERENCES platform.company(id),
  id                uuid NOT NULL DEFAULT gen_random_uuid(),
  employee_id       uuid NOT NULL,
  label             text NOT NULL,
  compensation_type text NOT NULL CHECK (compensation_type IN
    ('hourly','monthly_salary','fixed_contract','per_mission','stipend','volunteer','custom')),
  currency          char(3),
  is_hours_based    boolean NOT NULL DEFAULT false,   -- l'estimation dépend des heures
  status            text NOT NULL DEFAULT 'active' CHECK (status IN ('active','ended')),
  created_by_membership_id uuid,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (id),
  UNIQUE (company_id, id),
  FOREIGN KEY (company_id, employee_id) REFERENCES hr.employee(company_id, id),
  FOREIGN KEY (company_id, created_by_membership_id) REFERENCES platform.membership(company_id, id),
  CHECK (compensation_type = 'volunteer' OR currency IS NOT NULL),
  CHECK (NOT (compensation_type = 'volunteer' AND is_hours_based AND currency IS NOT NULL))
);
CREATE INDEX ON payroll.compensation_arrangement (company_id, employee_id);

-- Paramètres versionnés (taux, périodicité, majorations, primes, retenues) :
-- JSON chiffré, schéma validé côté serveur selon compensation_type.
-- NULL pour un bénévole sans montant. On ajoute une version, on ne modifie jamais.
CREATE TABLE payroll.compensation_arrangement_version (
  company_id     uuid NOT NULL,
  id             uuid NOT NULL DEFAULT gen_random_uuid(),
  arrangement_id uuid NOT NULL,
  valid_during   daterange NOT NULL,
  parameters_enc bytea,
  key_id         text,
  schema_version integer NOT NULL DEFAULT 1,
  reason         text,
  created_by_membership_id uuid,
  created_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (id),
  UNIQUE (company_id, id),
  FOREIGN KEY (company_id, arrangement_id) REFERENCES payroll.compensation_arrangement(company_id, id),
  FOREIGN KEY (company_id, created_by_membership_id) REFERENCES platform.membership(company_id, id),
  EXCLUDE USING gist (company_id WITH =, arrangement_id WITH =, valid_during WITH &&),
  CHECK (parameters_enc IS NULL OR key_id IS NOT NULL)
);
CALL app.make_append_only('payroll.compensation_arrangement_version');

CREATE TABLE payroll.pay_period (
  company_id uuid NOT NULL REFERENCES platform.company(id),
  id         uuid NOT NULL DEFAULT gen_random_uuid(),
  label      text NOT NULL,
  period     daterange NOT NULL,
  status     text NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
  closed_at  timestamptz,
  closed_by_membership_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (id),
  UNIQUE (company_id, id),
  FOREIGN KEY (company_id, closed_by_membership_id) REFERENCES platform.membership(company_id, id),
  CHECK ((status = 'closed') = (closed_at IS NOT NULL))
);

-- Estimation indicative : toujours étiquetée par sa base de calcul, jamais source de vérité.
CREATE TABLE payroll.estimate_snapshot (
  company_id            uuid NOT NULL,
  id                    uuid NOT NULL DEFAULT gen_random_uuid(),
  employee_id           uuid NOT NULL,
  arrangement_version_id uuid NOT NULL,
  pay_period_id         uuid NOT NULL,
  amount_enc            bytea NOT NULL,
  key_id                text NOT NULL,
  currency              char(3) NOT NULL,
  basis                 text NOT NULL CHECK (basis IN ('declared','partially_validated','validated')),
  input_minutes         integer NOT NULL CHECK (input_minutes >= 0),
  computed_by_membership_id uuid,
  computed_at           timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (id),
  FOREIGN KEY (company_id, employee_id) REFERENCES hr.employee(company_id, id),
  FOREIGN KEY (company_id, arrangement_version_id)
    REFERENCES payroll.compensation_arrangement_version(company_id, id),
  FOREIGN KEY (company_id, pay_period_id) REFERENCES payroll.pay_period(company_id, id),
  FOREIGN KEY (company_id, computed_by_membership_id) REFERENCES platform.membership(company_id, id)
);
CREATE INDEX ON payroll.estimate_snapshot (company_id, employee_id, pay_period_id, computed_at DESC);
CALL app.make_append_only('payroll.estimate_snapshot');

-- Statuts : états de base fixes (la logique en dépend) + états spéciaux
-- personnalisables par entreprise, rattachés à un état de base.
CREATE TABLE payroll.payment_status_definition (
  company_id uuid NOT NULL REFERENCES platform.company(id),
  id         uuid NOT NULL DEFAULT gen_random_uuid(),
  code       text NOT NULL,
  label      text NOT NULL,
  base_state text NOT NULL CHECK (base_state IN
    ('not_due','pending','in_progress','paid','partial','failed','on_hold','cancelled')),
  is_system  boolean NOT NULL DEFAULT false,
  is_active  boolean NOT NULL DEFAULT true,
  sort_order integer NOT NULL DEFAULT 0,
  PRIMARY KEY (id),
  UNIQUE (company_id, id),
  UNIQUE (company_id, code)
);

-- Ce qui est dû à un collaborateur pour une période (ou une mission, un forfait…).
CREATE TABLE payroll.payment_obligation (
  company_id           uuid NOT NULL,
  id                   uuid NOT NULL DEFAULT gen_random_uuid(),
  employee_id          uuid NOT NULL,
  arrangement_id       uuid,
  pay_period_id        uuid,
  description          text,
  amount_enc           bytea,
  key_id               text,
  currency             char(3),
  due_on               date,
  status_definition_id uuid NOT NULL,
  base_state           text NOT NULL DEFAULT 'not_due' CHECK (base_state IN
    ('not_due','pending','in_progress','paid','partial','failed','on_hold','cancelled')),
  validation_status    text NOT NULL DEFAULT 'draft' CHECK (validation_status IN ('draft','validated')),
  prepared_by_membership_id  uuid,
  validated_by_membership_id uuid,
  validated_at         timestamptz,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (id),
  UNIQUE (company_id, id),
  FOREIGN KEY (company_id, employee_id)   REFERENCES hr.employee(company_id, id),
  FOREIGN KEY (company_id, arrangement_id) REFERENCES payroll.compensation_arrangement(company_id, id),
  FOREIGN KEY (company_id, pay_period_id) REFERENCES payroll.pay_period(company_id, id),
  FOREIGN KEY (company_id, status_definition_id) REFERENCES payroll.payment_status_definition(company_id, id),
  FOREIGN KEY (company_id, prepared_by_membership_id)  REFERENCES platform.membership(company_id, id),
  FOREIGN KEY (company_id, validated_by_membership_id) REFERENCES platform.membership(company_id, id),
  CHECK (amount_enc IS NULL OR (key_id IS NOT NULL AND currency IS NOT NULL)),
  CHECK ((validation_status = 'validated') = (validated_at IS NOT NULL AND validated_by_membership_id IS NOT NULL))
);
CREATE INDEX ON payroll.payment_obligation (company_id, employee_id, due_on);
CREATE INDEX ON payroll.payment_obligation (company_id, base_state);

-- Historique des changements de statut : écrit automatiquement par trigger.
CREATE TABLE payroll.payment_status_event (
  company_id            uuid NOT NULL,
  id                    uuid NOT NULL DEFAULT gen_random_uuid(),
  obligation_id         uuid NOT NULL,
  from_status_definition_id uuid,
  to_status_definition_id   uuid NOT NULL,
  from_base_state       text,
  to_base_state         text NOT NULL,
  effective_on          date NOT NULL DEFAULT current_date,
  reason                text,
  reference             text,
  document_id           uuid,
  actor_membership_id   uuid,
  created_at            timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (id),
  FOREIGN KEY (company_id, obligation_id) REFERENCES payroll.payment_obligation(company_id, id),
  FOREIGN KEY (company_id, actor_membership_id) REFERENCES platform.membership(company_id, id)
);
CREATE INDEX ON payroll.payment_status_event (company_id, obligation_id, created_at);
CALL app.make_append_only('payroll.payment_status_event');

CREATE TABLE payroll.pay_document (
  company_id          uuid NOT NULL,
  id                  uuid NOT NULL DEFAULT gen_random_uuid(),
  obligation_id       uuid,
  employee_id         uuid NOT NULL,
  file_id             uuid NOT NULL,
  kind                text NOT NULL CHECK (kind IN ('recap','proof','statement','other')),
  visible_to_employee boolean NOT NULL DEFAULT false,
  created_by_membership_id uuid,
  created_at          timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (id),
  FOREIGN KEY (company_id, obligation_id) REFERENCES payroll.payment_obligation(company_id, id),
  FOREIGN KEY (company_id, employee_id)   REFERENCES hr.employee(company_id, id),
  FOREIGN KEY (company_id, file_id)       REFERENCES platform.file_object(company_id, id),
  FOREIGN KEY (company_id, created_by_membership_id) REFERENCES platform.membership(company_id, id)
);

-- Statuts par défaut d'une entreprise.
CREATE FUNCTION payroll.seed_status_definitions(p_company uuid) RETURNS void
LANGUAGE sql AS
$$
  INSERT INTO payroll.payment_status_definition (company_id, code, label, base_state, is_system, sort_order)
  VALUES
    (p_company,'not_due','Non échu','not_due',true,10),
    (p_company,'pending','À payer','pending',true,20),
    (p_company,'in_progress','En cours','in_progress',true,30),
    (p_company,'paid','Effectué','paid',true,40),
    (p_company,'partial','Partiel','partial',true,50),
    (p_company,'failed','Échoué','failed',true,60),
    (p_company,'on_hold','Suspendu','on_hold',true,70),
    (p_company,'cancelled','Annulé','cancelled',true,80)
$$;

-- Règles métier sur l'obligation de paiement :
--  * base_state suit toujours la définition de statut ;
--  * validation du montant : quatre yeux si 'payroll.four_eyes' = true ;
--  * in_progress / paid / partial exigent un montant validé ;
--  * tout changement de statut crée un payment_status_event.
CREATE FUNCTION payroll.guard_obligation() RETURNS trigger
LANGUAGE plpgsql AS
$$
DECLARE v_base text; v_four_eyes boolean;
BEGIN
  SELECT d.base_state INTO v_base
  FROM payroll.payment_status_definition d
  WHERE d.id = NEW.status_definition_id AND d.company_id = NEW.company_id;
  IF v_base IS NULL THEN
    RAISE EXCEPTION 'Statut de paiement inconnu' USING ERRCODE = 'JB040';
  END IF;
  NEW.base_state := v_base;

  IF NEW.validation_status = 'validated'
     AND (TG_OP = 'INSERT' OR OLD.validation_status <> 'validated') THEN
    SELECT COALESCE((cs.value)::text::boolean, false) INTO v_four_eyes
    FROM platform.company_setting cs
    WHERE cs.company_id = NEW.company_id AND cs.key = 'payroll.four_eyes';
    IF COALESCE(v_four_eyes, false)
       AND NEW.validated_by_membership_id IS NOT DISTINCT FROM NEW.prepared_by_membership_id THEN
      RAISE EXCEPTION 'Quatre yeux : le validateur doit différer du préparateur'
        USING ERRCODE = 'JB041';
    END IF;
  END IF;

  IF TG_OP = 'UPDATE' AND OLD.validation_status = 'validated'
     AND NEW.amount_enc IS DISTINCT FROM OLD.amount_enc THEN
    RAISE EXCEPTION 'Montant validé : non modifiable (créer une nouvelle obligation)'
      USING ERRCODE = 'JB042';
  END IF;

  IF NEW.base_state IN ('in_progress','paid','partial')
     AND (NEW.validation_status <> 'validated' OR NEW.amount_enc IS NULL) THEN
    RAISE EXCEPTION 'Le montant définitif doit être validé avant ce statut'
      USING ERRCODE = 'JB043';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER obligation_guard BEFORE INSERT OR UPDATE ON payroll.payment_obligation
  FOR EACH ROW EXECUTE FUNCTION payroll.guard_obligation();

CREATE FUNCTION payroll.log_status_change() RETURNS trigger
LANGUAGE plpgsql AS
$$
BEGIN
  IF TG_OP = 'INSERT' OR NEW.status_definition_id <> OLD.status_definition_id THEN
    INSERT INTO payroll.payment_status_event
      (company_id, obligation_id, from_status_definition_id, to_status_definition_id,
       from_base_state, to_base_state, effective_on, reason, reference, actor_membership_id)
    VALUES
      (NEW.company_id, NEW.id,
       CASE WHEN TG_OP = 'UPDATE' THEN OLD.status_definition_id END,
       NEW.status_definition_id,
       CASE WHEN TG_OP = 'UPDATE' THEN OLD.base_state END,
       NEW.base_state,
       COALESCE(NULLIF(current_setting('app.status_effective_on', true), '')::date, current_date),
       NULLIF(current_setting('app.change_reason', true), ''),
       NULLIF(current_setting('app.change_reference', true), ''),
       app.current_membership_id());
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER obligation_status_log AFTER INSERT OR UPDATE ON payroll.payment_obligation
  FOR EACH ROW EXECUTE FUNCTION payroll.log_status_change();
