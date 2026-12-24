-- Up Migration
-- =====================================================================
-- Jobly — 008 Absence : congés et absences
-- Le solde est calculé à partir d'un grand livre de mouvements (append-only),
-- jamais d'un compteur modifiable. Règles et soldes configurables par pays
-- et par entreprise (leave_type.accrual_rule).
-- =====================================================================

CREATE TABLE absence.leave_type (
  company_id          uuid NOT NULL REFERENCES platform.company(id),
  id                  uuid NOT NULL DEFAULT gen_random_uuid(),
  code                text NOT NULL,
  name                text NOT NULL,
  unit                text NOT NULL DEFAULT 'days' CHECK (unit IN ('days','hours')),
  is_paid             boolean NOT NULL DEFAULT true,
  requires_balance    boolean NOT NULL DEFAULT true,
  requires_attachment boolean NOT NULL DEFAULT false,
  accrual_rule        jsonb,
  color               text,
  is_active           boolean NOT NULL DEFAULT true,
  created_at          timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (id),
  UNIQUE (company_id, id),
  UNIQUE (company_id, code)
);

CREATE TABLE absence.holiday_calendar (
  company_id       uuid NOT NULL REFERENCES platform.company(id),
  id               uuid NOT NULL DEFAULT gen_random_uuid(),
  name             text NOT NULL,
  country_code     char(2),
  establishment_id uuid,
  PRIMARY KEY (id),
  UNIQUE (company_id, id),
  FOREIGN KEY (company_id, establishment_id) REFERENCES platform.establishment(company_id, id)
);

CREATE TABLE absence.holiday (
  company_id  uuid NOT NULL,
  id          uuid NOT NULL DEFAULT gen_random_uuid(),
  calendar_id uuid NOT NULL,
  holiday_on  date NOT NULL,
  name        text NOT NULL,
  is_half_day boolean NOT NULL DEFAULT false,
  PRIMARY KEY (id),
  UNIQUE (calendar_id, holiday_on),
  FOREIGN KEY (company_id, calendar_id) REFERENCES absence.holiday_calendar(company_id, id)
);

CREATE TABLE absence.leave_request (
  company_id      uuid NOT NULL,
  id              uuid NOT NULL DEFAULT gen_random_uuid(),
  employee_id     uuid NOT NULL,
  leave_type_id   uuid NOT NULL,
  starts_on       date NOT NULL,
  ends_on         date NOT NULL,
  starts_half_day boolean NOT NULL DEFAULT false,
  ends_half_day   boolean NOT NULL DEFAULT false,
  quantity        numeric(8,2) NOT NULL CHECK (quantity > 0),   -- unité du type
  reason_category text,
  comment         text,
  attachment_file_id uuid,
  status          text NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending','approved','rejected','canceled','withdrawn')),
  decision_comment text,
  submitted_at    timestamptz NOT NULL DEFAULT now(),
  decided_at      timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (id),
  UNIQUE (company_id, id),
  FOREIGN KEY (company_id, employee_id)   REFERENCES hr.employee(company_id, id),
  FOREIGN KEY (company_id, leave_type_id) REFERENCES absence.leave_type(company_id, id),
  FOREIGN KEY (company_id, attachment_file_id) REFERENCES platform.file_object(company_id, id),
  CHECK (ends_on >= starts_on),
  CHECK (status <> 'rejected' OR decision_comment IS NOT NULL)   -- refus justifié
);
CREATE INDEX ON absence.leave_request (company_id, employee_id, starts_on);
CREATE INDEX ON absence.leave_request (company_id, status) WHERE status = 'pending';

-- Grand livre : quantité signée (accrual/carry_over >= 0 ; taken/expiry <= 0).
CREATE TABLE absence.leave_ledger_entry (
  company_id       uuid NOT NULL,
  id               uuid NOT NULL DEFAULT gen_random_uuid(),
  employee_id      uuid NOT NULL,
  leave_type_id    uuid NOT NULL,
  entry_type       text NOT NULL CHECK (entry_type IN
                   ('accrual','taken','adjustment','carry_over','expiry','reversal')),
  quantity         numeric(8,2) NOT NULL,
  effective_on     date NOT NULL,
  leave_request_id uuid,
  reason           text,
  created_by_membership_id uuid,
  created_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (id),
  FOREIGN KEY (company_id, employee_id)   REFERENCES hr.employee(company_id, id),
  FOREIGN KEY (company_id, leave_type_id) REFERENCES absence.leave_type(company_id, id),
  FOREIGN KEY (company_id, leave_request_id) REFERENCES absence.leave_request(company_id, id),
  FOREIGN KEY (company_id, created_by_membership_id) REFERENCES platform.membership(company_id, id),
  CHECK (entry_type NOT IN ('accrual','carry_over') OR quantity >= 0),
  CHECK (entry_type NOT IN ('taken','expiry') OR quantity <= 0),
  CHECK (entry_type NOT IN ('adjustment','reversal') OR reason IS NOT NULL)
);
CREATE INDEX ON absence.leave_ledger_entry (company_id, employee_id, leave_type_id);
CALL app.make_append_only('absence.leave_ledger_entry');

CREATE VIEW absence.leave_balance WITH (security_invoker = true) AS
SELECT company_id, employee_id, leave_type_id, sum(quantity) AS balance
FROM absence.leave_ledger_entry
GROUP BY company_id, employee_id, leave_type_id;

-- Pas de solde négatif pour les types qui exigent un solde.
CREATE FUNCTION absence.guard_ledger() RETURNS trigger
LANGUAGE plpgsql AS
$$
DECLARE v_requires boolean; v_balance numeric;
BEGIN
  IF NEW.quantity < 0 THEN
    SELECT lt.requires_balance INTO v_requires
    FROM absence.leave_type lt WHERE lt.id = NEW.leave_type_id;
    IF COALESCE(v_requires, false) THEN
      PERFORM pg_advisory_xact_lock(hashtextextended(NEW.employee_id::text || NEW.leave_type_id::text, 0));
      SELECT COALESCE(sum(quantity), 0) INTO v_balance
      FROM absence.leave_ledger_entry
      WHERE employee_id = NEW.employee_id AND leave_type_id = NEW.leave_type_id;
      IF v_balance + NEW.quantity < 0 THEN
        RAISE EXCEPTION 'INSUFFICIENT_LEAVE_BALANCE' USING ERRCODE = 'JB030';
      END IF;
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER ledger_guard BEFORE INSERT ON absence.leave_ledger_entry
  FOR EACH ROW EXECUTE FUNCTION absence.guard_ledger();

-- Chaîne de validation configurable.
CREATE TABLE absence.leave_approval_rule (
  company_id     uuid NOT NULL REFERENCES platform.company(id),
  id             uuid NOT NULL DEFAULT gen_random_uuid(),
  leave_type_id  uuid,                       -- NULL = tous les types
  step_no        integer NOT NULL CHECK (step_no >= 1),
  approver_kind  text NOT NULL CHECK (approver_kind IN
                 ('direct_manager','department_head','role','employee')),
  role_id        uuid REFERENCES iam.role(id),
  approver_employee_id uuid,
  min_quantity   numeric(8,2),               -- étape appliquée à partir de cette durée
  PRIMARY KEY (id),
  FOREIGN KEY (company_id, leave_type_id)        REFERENCES absence.leave_type(company_id, id),
  FOREIGN KEY (company_id, approver_employee_id) REFERENCES hr.employee(company_id, id),
  CHECK (approver_kind <> 'role' OR role_id IS NOT NULL),
  CHECK (approver_kind <> 'employee' OR approver_employee_id IS NOT NULL)
);
CREATE UNIQUE INDEX leave_rule_step_unique ON absence.leave_approval_rule
  (company_id, COALESCE(leave_type_id, '00000000-0000-0000-0000-000000000000'::uuid), step_no);

CREATE TABLE absence.leave_approval_step (
  company_id        uuid NOT NULL,
  id                uuid NOT NULL DEFAULT gen_random_uuid(),
  leave_request_id  uuid NOT NULL,
  step_no           integer NOT NULL,
  approver_kind     text NOT NULL,
  approver_membership_id uuid,
  status            text NOT NULL DEFAULT 'waiting'
                    CHECK (status IN ('waiting','pending','approved','rejected','skipped')),
  decided_by_membership_id uuid,
  decided_at        timestamptz,
  comment           text,
  PRIMARY KEY (id),
  UNIQUE (leave_request_id, step_no),
  FOREIGN KEY (company_id, leave_request_id) REFERENCES absence.leave_request(company_id, id),
  FOREIGN KEY (company_id, approver_membership_id) REFERENCES platform.membership(company_id, id),
  FOREIGN KEY (company_id, decided_by_membership_id) REFERENCES platform.membership(company_id, id),
  CHECK (status <> 'rejected' OR comment IS NOT NULL)
);

-- Interdit d'approuver ou refuser sa propre demande.
CREATE FUNCTION absence.guard_approval_step() RETURNS trigger
LANGUAGE plpgsql AS
$$
DECLARE v_requester uuid;
BEGIN
  IF NEW.decided_by_membership_id IS NOT NULL
     AND NEW.decided_by_membership_id IS DISTINCT FROM OLD.decided_by_membership_id THEN
    SELECT e.membership_id INTO v_requester
    FROM absence.leave_request lr JOIN hr.employee e ON e.id = lr.employee_id
    WHERE lr.id = NEW.leave_request_id;
    IF v_requester = NEW.decided_by_membership_id THEN
      RAISE EXCEPTION 'Auto-validation interdite' USING ERRCODE = 'JB031';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER approval_step_guard BEFORE UPDATE ON absence.leave_approval_step
  FOR EACH ROW EXECUTE FUNCTION absence.guard_approval_step();
