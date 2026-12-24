-- Up Migration
-- =====================================================================
-- Jobly — 003 HR : collaborateurs
-- Un collaborateur (hr.employee) peut exister sans compte (membership_id NULL),
-- par exemple un bénévole ou un salarié sans smartphone.
-- Les données personnelles sensibles sont isolées dans hr.employee_private
-- (permission dédiée employees.private.view).
-- =====================================================================

CREATE TABLE hr.employee (
  company_id            uuid NOT NULL REFERENCES platform.company(id),
  id                    uuid NOT NULL DEFAULT gen_random_uuid(),
  membership_id         uuid,
  establishment_id      uuid,
  primary_department_id uuid,                 -- FK ajoutée en 004 (org.department)
  employee_number       text,
  first_name            text NOT NULL,
  last_name             text NOT NULL,
  work_email            citext,
  work_phone            text,
  job_title             text,
  status                text NOT NULL DEFAULT 'pending'
                        CHECK (status IN ('pending','active','on_leave','suspended','archived')),
  hired_on              date,
  left_on               date,
  archived_at           timestamptz,
  created_by_membership_id uuid,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (id),
  UNIQUE (company_id, id),
  UNIQUE (company_id, membership_id),
  UNIQUE (company_id, employee_number),
  FOREIGN KEY (company_id, membership_id)    REFERENCES platform.membership(company_id, id),
  FOREIGN KEY (company_id, establishment_id) REFERENCES platform.establishment(company_id, id),
  FOREIGN KEY (company_id, created_by_membership_id) REFERENCES platform.membership(company_id, id),
  CHECK (left_on IS NULL OR hired_on IS NULL OR left_on >= hired_on),
  CHECK ((status = 'archived') = (archived_at IS NOT NULL))
);
CREATE INDEX ON hr.employee (company_id, status);
CREATE INDEX ON hr.employee (company_id, last_name, first_name);

-- Données personnelles sensibles (chiffrées au niveau applicatif).
CREATE TABLE hr.employee_private (
  company_id          uuid NOT NULL,
  employee_id         uuid NOT NULL,
  birth_date          date,
  personal_email      citext,
  personal_phone      text,
  address_enc         bytea,
  national_id_enc     bytea,
  emergency_contact_enc bytea,
  key_id              text,
  updated_at          timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (employee_id),
  FOREIGN KEY (company_id, employee_id) REFERENCES hr.employee(company_id, id)
);

-- Contrat au sens large : salarié, freelance, bénévole… (aucun montant ici).
CREATE TABLE hr.employment_contract (
  company_id     uuid NOT NULL,
  id             uuid NOT NULL DEFAULT gen_random_uuid(),
  employee_id    uuid NOT NULL,
  contract_type  text NOT NULL CHECK (contract_type IN
                 ('permanent','fixed_term','internship','apprenticeship',
                  'freelance','volunteer','other')),
  starts_on      date NOT NULL,
  ends_on        date,
  weekly_minutes integer CHECK (weekly_minutes IS NULL OR weekly_minutes BETWEEN 0 AND 10080),
  notes          text,
  file_id        uuid,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (id),
  UNIQUE (company_id, id),
  FOREIGN KEY (company_id, employee_id) REFERENCES hr.employee(company_id, id),
  FOREIGN KEY (company_id, file_id)     REFERENCES platform.file_object(company_id, id),
  CHECK (ends_on IS NULL OR ends_on >= starts_on)
);
CREATE INDEX ON hr.employment_contract (company_id, employee_id, starts_on DESC);

CREATE TABLE hr.employee_document (
  company_id          uuid NOT NULL,
  id                  uuid NOT NULL DEFAULT gen_random_uuid(),
  employee_id         uuid NOT NULL,
  file_id             uuid NOT NULL,
  kind                text NOT NULL,
  visible_to_employee boolean NOT NULL DEFAULT false,
  created_at          timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (id),
  UNIQUE (company_id, id),
  FOREIGN KEY (company_id, employee_id) REFERENCES hr.employee(company_id, id),
  FOREIGN KEY (company_id, file_id)     REFERENCES platform.file_object(company_id, id)
);

-- Invitations (créées avant l'acceptation du compte).
CREATE TABLE platform.invitation (
  company_id        uuid NOT NULL REFERENCES platform.company(id),
  id                uuid NOT NULL DEFAULT gen_random_uuid(),
  email             citext NOT NULL,
  employee_id       uuid,
  token_hash        bytea NOT NULL UNIQUE,
  invited_by_membership_id uuid,
  expires_at        timestamptz NOT NULL,
  accepted_at       timestamptz,
  revoked_at        timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (id),
  UNIQUE (company_id, id),
  FOREIGN KEY (company_id, employee_id) REFERENCES hr.employee(company_id, id),
  FOREIGN KEY (company_id, invited_by_membership_id) REFERENCES platform.membership(company_id, id)
);
