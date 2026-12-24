-- Up Migration
-- =====================================================================
-- Jobly — 007 Worktime : temps de travail
-- Principes : la déclaration du collaborateur est l'enregistrement initial
-- officiel ; chaque version est conservée (append-only) ; une contestation
-- n'efface rien ; trois niveaux de minutes (déclarées / validées / paie).
-- Horodatages en UTC + fuseau de l'établissement ; la journée de travail est
-- rattachée à la date LOCALE de début (gère minuit et changements d'heure).
-- États (snake_case) : submitted, confirmed, disputed, correction_requested,
-- corrected, closed.
-- =====================================================================

CREATE TABLE worktime.project (
  company_id  uuid NOT NULL REFERENCES platform.company(id),
  id          uuid NOT NULL DEFAULT gen_random_uuid(),
  code        text,
  name        text NOT NULL,
  is_active   boolean NOT NULL DEFAULT true,
  archived_at timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (id),
  UNIQUE (company_id, id),
  UNIQUE (company_id, code)
);

CREATE TABLE worktime.work_schedule (
  company_id       uuid NOT NULL REFERENCES platform.company(id),
  id               uuid NOT NULL DEFAULT gen_random_uuid(),
  name             text NOT NULL,
  employee_id      uuid,
  establishment_id uuid,
  timezone         text NOT NULL,
  valid_during     daterange NOT NULL DEFAULT daterange(current_date, NULL, '[)'),
  weekly_pattern   jsonb NOT NULL,       -- {"mon":[{"start":"09:00","end":"17:00","break_minutes":60}],…}
  created_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (id),
  UNIQUE (company_id, id),
  FOREIGN KEY (company_id, employee_id)      REFERENCES hr.employee(company_id, id),
  FOREIGN KEY (company_id, establishment_id) REFERENCES platform.establishment(company_id, id),
  CHECK (num_nonnulls(employee_id, establishment_id) = 1),
  CHECK (jsonb_typeof(weekly_pattern) = 'object')
);

CREATE TABLE worktime.planned_shift (
  company_id  uuid NOT NULL,
  id          uuid NOT NULL DEFAULT gen_random_uuid(),
  employee_id uuid NOT NULL,
  starts_at   timestamptz NOT NULL,
  ends_at     timestamptz NOT NULL,
  project_id  uuid,
  notes       text,
  created_by_membership_id uuid,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (id),
  FOREIGN KEY (company_id, employee_id) REFERENCES hr.employee(company_id, id),
  FOREIGN KEY (company_id, project_id)  REFERENCES worktime.project(company_id, id),
  FOREIGN KEY (company_id, created_by_membership_id) REFERENCES platform.membership(company_id, id),
  CHECK (ends_at > starts_at)
);
CREATE INDEX ON worktime.planned_shift (company_id, employee_id, starts_at);

CREATE TABLE worktime.overtime_rule (
  company_id       uuid NOT NULL REFERENCES platform.company(id),
  id               uuid NOT NULL DEFAULT gen_random_uuid(),
  name             text NOT NULL,
  establishment_id uuid,
  rule             jsonb NOT NULL,   -- seuils journaliers/hebdomadaires, coefficients
  valid_during     daterange NOT NULL DEFAULT daterange(current_date, NULL, '[)'),
  created_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (id),
  FOREIGN KEY (company_id, establishment_id) REFERENCES platform.establishment(company_id, id)
);

-- Période de saisie : une fois close, plus rien ne bouge sans réouverture tracée.
CREATE TABLE worktime.time_period (
  company_id uuid NOT NULL REFERENCES platform.company(id),
  id         uuid NOT NULL DEFAULT gen_random_uuid(),
  period     daterange NOT NULL,
  status     text NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
  closed_by_membership_id uuid,
  closed_at  timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (id),
  UNIQUE (company_id, id),
  FOREIGN KEY (company_id, closed_by_membership_id) REFERENCES platform.membership(company_id, id),
  EXCLUDE USING gist (company_id WITH =, period WITH &&),
  CHECK ((status = 'closed') = (closed_at IS NOT NULL))
);

CREATE TABLE worktime.time_entry (
  company_id          uuid NOT NULL,
  id                  uuid NOT NULL DEFAULT gen_random_uuid(),
  employee_id         uuid NOT NULL,
  work_date           date NOT NULL,      -- date locale de début
  status              text NOT NULL DEFAULT 'submitted'
                      CHECK (status IN ('submitted','confirmed','disputed',
                                        'correction_requested','corrected','closed')),
  current_version_no  integer NOT NULL DEFAULT 1,
  declared_minutes    integer NOT NULL CHECK (declared_minutes >= 0),
  validated_minutes   integer CHECK (validated_minutes IS NULL OR validated_minutes >= 0),
  payroll_minutes     integer CHECK (payroll_minutes IS NULL OR payroll_minutes >= 0),
  time_period_id      uuid,
  confirmed_by_membership_id uuid,
  confirmed_at        timestamptz,
  closed_at           timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (id),
  UNIQUE (company_id, id),
  FOREIGN KEY (company_id, employee_id)   REFERENCES hr.employee(company_id, id),
  FOREIGN KEY (company_id, time_period_id) REFERENCES worktime.time_period(company_id, id),
  FOREIGN KEY (company_id, confirmed_by_membership_id) REFERENCES platform.membership(company_id, id)
);
CREATE INDEX ON worktime.time_entry (company_id, employee_id, work_date);
CREATE INDEX ON worktime.time_entry (company_id, status) WHERE status <> 'closed';

-- Une ligne par version soumise : la déclaration initiale n'est jamais perdue.
CREATE TABLE worktime.time_entry_version (
  company_id    uuid NOT NULL,
  id            uuid NOT NULL DEFAULT gen_random_uuid(),
  time_entry_id uuid NOT NULL,
  version_no    integer NOT NULL CHECK (version_no >= 1),
  started_at    timestamptz NOT NULL,
  ended_at      timestamptz NOT NULL,
  timezone      text NOT NULL,
  breaks        jsonb NOT NULL DEFAULT '[]'::jsonb,   -- [{"start":"…","end":"…"}]
  break_minutes integer NOT NULL DEFAULT 0 CHECK (break_minutes >= 0),
  worked_minutes integer NOT NULL CHECK (worked_minutes >= 0),
  project_id    uuid,
  activity      text,
  comment       text,
  submitted_by_membership_id uuid NOT NULL,
  submitted_on_behalf boolean NOT NULL DEFAULT false,
  change_reason text,
  submitted_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (id),
  UNIQUE (time_entry_id, version_no),
  FOREIGN KEY (company_id, time_entry_id) REFERENCES worktime.time_entry(company_id, id),
  FOREIGN KEY (company_id, project_id)    REFERENCES worktime.project(company_id, id),
  FOREIGN KEY (company_id, submitted_by_membership_id) REFERENCES platform.membership(company_id, id),
  CHECK (ended_at > started_at),
  CHECK (jsonb_typeof(breaks) = 'array'),
  CHECK (worked_minutes = floor(extract(epoch FROM (ended_at - started_at)) / 60)::integer - break_minutes),
  CHECK (NOT submitted_on_behalf OR change_reason IS NOT NULL)
);
CALL app.make_append_only('worktime.time_entry_version');

-- Journal des échanges (contestation, demande de correction, réponse, commentaires).
CREATE TABLE worktime.time_entry_event (
  company_id    uuid NOT NULL,
  id            uuid NOT NULL DEFAULT gen_random_uuid(),
  time_entry_id uuid NOT NULL,
  event_type    text NOT NULL CHECK (event_type IN
    ('submitted','confirmed','disputed','correction_requested','corrected',
     'commented','closed','reopened')),
  version_no    integer,
  actor_membership_id uuid NOT NULL,
  comment       text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (id),
  FOREIGN KEY (company_id, time_entry_id) REFERENCES worktime.time_entry(company_id, id),
  FOREIGN KEY (company_id, actor_membership_id) REFERENCES platform.membership(company_id, id),
  CHECK (event_type NOT IN ('disputed','correction_requested') OR comment IS NOT NULL)
);
CREATE INDEX ON worktime.time_entry_event (company_id, time_entry_id, created_at);
CALL app.make_append_only('worktime.time_entry_event');

-- Transitions autorisées + séparation des tâches (pas d'auto-validation).
CREATE FUNCTION worktime.guard_time_entry() RETURNS trigger
LANGUAGE plpgsql AS
$$
DECLARE v_emp_membership uuid; v_actor uuid;
BEGIN
  IF OLD.status = 'closed' THEN
    RAISE EXCEPTION 'Déclaration clôturée : modification interdite' USING ERRCODE = 'JB020';
  END IF;

  IF NEW.status <> OLD.status THEN
    IF NOT ((OLD.status, NEW.status) IN (
        ('submitted','confirmed'),('submitted','disputed'),('submitted','correction_requested'),
        ('disputed','correction_requested'),('disputed','confirmed'),
        ('correction_requested','corrected'),
        ('corrected','confirmed'),('corrected','disputed'),('corrected','correction_requested'),
        ('confirmed','disputed'),
        ('submitted','closed'),('confirmed','closed'),('disputed','closed'),
        ('correction_requested','closed'),('corrected','closed'))) THEN
      RAISE EXCEPTION 'Transition % -> % non autorisée', OLD.status, NEW.status
        USING ERRCODE = 'JB021';
    END IF;

    IF NEW.status IN ('confirmed','disputed','correction_requested') THEN
      v_actor := app.current_membership_id();
      SELECT e.membership_id INTO v_emp_membership
      FROM hr.employee e WHERE e.id = NEW.employee_id;
      IF v_actor IS NOT NULL AND v_actor = v_emp_membership THEN
        RAISE EXCEPTION 'Un collaborateur ne peut pas confirmer ni contester ses propres heures'
          USING ERRCODE = 'JB022';
      END IF;
    END IF;
    IF NEW.status = 'closed' THEN NEW.closed_at := COALESCE(NEW.closed_at, now()); END IF;
    IF NEW.status = 'confirmed' THEN NEW.confirmed_at := COALESCE(NEW.confirmed_at, now()); END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER time_entry_guard BEFORE UPDATE ON worktime.time_entry
  FOR EACH ROW EXECUTE FUNCTION worktime.guard_time_entry();

-- Une version ne peut être ajoutée qu'à une déclaration non clôturée ; si elle
-- n'est pas soumise par le collaborateur lui-même, elle est marquée « pour le compte de ».
CREATE FUNCTION worktime.guard_time_entry_version() RETURNS trigger
LANGUAGE plpgsql AS
$$
DECLARE v_status text; v_emp_membership uuid;
BEGIN
  SELECT te.status, e.membership_id INTO v_status, v_emp_membership
  FROM worktime.time_entry te JOIN hr.employee e ON e.id = te.employee_id
  WHERE te.id = NEW.time_entry_id;
  IF v_status = 'closed' THEN
    RAISE EXCEPTION 'Déclaration clôturée : nouvelle version interdite' USING ERRCODE = 'JB020';
  END IF;
  IF NEW.submitted_by_membership_id IS DISTINCT FROM v_emp_membership
     AND NOT NEW.submitted_on_behalf THEN
    RAISE EXCEPTION 'Version saisie par un tiers : submitted_on_behalf et motif obligatoires'
      USING ERRCODE = 'JB023';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER time_entry_version_guard BEFORE INSERT ON worktime.time_entry_version
  FOR EACH ROW EXECUTE FUNCTION worktime.guard_time_entry_version();

-- Période close : aucune déclaration ne peut y être rattachée puis modifiée.
CREATE FUNCTION worktime.guard_period_closed() RETURNS trigger
LANGUAGE plpgsql AS
$$
BEGIN
  IF OLD.status = 'closed' AND NEW.status = 'closed'
     AND (NEW.period IS DISTINCT FROM OLD.period) THEN
    RAISE EXCEPTION 'Période close : intervalle non modifiable' USING ERRCODE = 'JB024';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER time_period_guard BEFORE UPDATE ON worktime.time_period
  FOR EACH ROW EXECUTE FUNCTION worktime.guard_period_closed();
