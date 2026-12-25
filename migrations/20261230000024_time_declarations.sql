-- Up Migration
-- Jobly — 024 Déclaration des heures : la base garantit l'historique, les durées et l'absence de chevauchement.
--
-- L'API ajoute une VERSION ; la durée, la plage, l'état et le journal de la déclaration en découlent (déclencheur).
-- Elle n'a donc plus le droit d'écrire elle-même ces valeurs, ni de supprimer une déclaration.

-- Plage de la version courante, recopiée ici pour interdire les chevauchements.
ALTER TABLE worktime.time_entry
  ADD COLUMN started_at   timestamptz NOT NULL,
  ADD COLUMN ended_at     timestamptz NOT NULL,
  ADD COLUMN is_cancelled boolean NOT NULL DEFAULT false,
  ALTER COLUMN declared_minutes SET DEFAULT 0,
  ADD CONSTRAINT time_entry_no_overlap EXCLUDE USING gist
    (company_id WITH =, employee_id WITH =, tstzrange(started_at, ended_at) WITH &&) WHERE (NOT is_cancelled),
  -- Une déclaration sans version ne peut pas être validée en base.
  ADD CONSTRAINT time_entry_current_version FOREIGN KEY (id, current_version_no)
    REFERENCES worktime.time_entry_version (time_entry_id, version_no) DEFERRABLE INITIALLY DEFERRED;

-- Déclaration faite par erreur : ramenée à 0 h avec un motif, la plage d'origine reste lisible.
DO $$
DECLARE v_name text;
BEGIN
  SELECT conname INTO STRICT v_name FROM pg_constraint
  WHERE conrelid = 'worktime.time_entry_version'::regclass AND contype = 'c'
    AND pg_get_constraintdef(oid) LIKE '%worked_minutes = %';
  EXECUTE format('ALTER TABLE worktime.time_entry_version DROP CONSTRAINT %I', v_name);
END $$;
ALTER TABLE worktime.time_entry_version
  ADD COLUMN is_cancellation boolean NOT NULL DEFAULT false,
  ADD CONSTRAINT time_entry_version_minutes CHECK (worked_minutes = CASE WHEN is_cancellation THEN 0
    ELSE floor(extract(epoch FROM (ended_at - started_at)) / 60)::integer - break_minutes END),
  ADD CONSTRAINT time_entry_version_cancel_reason CHECK (NOT is_cancellation OR change_reason IS NOT NULL),
  ADD CONSTRAINT time_entry_version_max_span CHECK (ended_at - started_at <= interval '16 hours');

-- Heures locales → instants. Une fin avant le début (ou égale) est celle du lendemain ; la durée réelle tient
-- compte des changements d'heure.
CREATE FUNCTION worktime.shift_bounds(p_date date, p_start time, p_end time, p_timezone text,
                                      OUT o_started_at timestamptz, OUT o_ended_at timestamptz)
LANGUAGE sql STABLE AS
$$
  SELECT (p_date + p_start) AT TIME ZONE p_timezone,
         (p_date + CASE WHEN p_end <= p_start THEN 1 ELSE 0 END + p_end) AT TIME ZONE p_timezone
$$;

-- Mois clôturé : aucune déclaration ne peut y être ajoutée, modifiée ni déplacée. Le verrou partagé fait
-- attendre les saisies pendant une clôture, qui prendra le même verrou en exclusif.
CREATE FUNCTION worktime.guard_closed_period() RETURNS trigger
LANGUAGE plpgsql AS
$$
BEGIN
  PERFORM pg_advisory_xact_lock_shared(hashtextextended('worktime.period:' || NEW.company_id, 0));
  IF EXISTS (SELECT 1 FROM worktime.time_period p
             WHERE p.company_id = NEW.company_id AND p.status = 'closed'
               AND (p.period @> NEW.work_date OR (TG_OP = 'UPDATE' AND p.period @> OLD.work_date))) THEN
    RAISE EXCEPTION 'Période clôturée' USING ERRCODE = 'JB040';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER time_entry_closed_period BEFORE INSERT OR UPDATE ON worktime.time_entry
  FOR EACH ROW EXECUTE FUNCTION worktime.guard_closed_period();

-- Transitions : une contestation peut aussi recevoir une correction, et « corrigée » exige une nouvelle version.
-- Codes JB040 à JB042 : JB020 et JB021 appartiennent aux invitations.
CREATE OR REPLACE FUNCTION worktime.guard_time_entry() RETURNS trigger
LANGUAGE plpgsql AS
$$
DECLARE v_emp_membership uuid; v_actor uuid;
BEGIN
  IF OLD.status = 'closed' THEN
    RAISE EXCEPTION 'Déclaration clôturée : modification interdite' USING ERRCODE = 'JB040';
  END IF;

  IF NEW.status <> OLD.status THEN
    IF NOT ((OLD.status, NEW.status) IN (
        ('submitted','confirmed'),('submitted','disputed'),('submitted','correction_requested'),
        ('disputed','correction_requested'),('disputed','confirmed'),('disputed','corrected'),
        ('correction_requested','corrected'),
        ('corrected','confirmed'),('corrected','disputed'),('corrected','correction_requested'),
        ('confirmed','disputed'),
        ('submitted','closed'),('confirmed','closed'),('disputed','closed'),
        ('correction_requested','closed'),('corrected','closed')))
       OR (NEW.status = 'corrected' AND NEW.current_version_no <= OLD.current_version_no) THEN
      RAISE EXCEPTION 'Transition % -> % non autorisée', OLD.status, NEW.status
        USING ERRCODE = 'JB041';
    END IF;

    IF NEW.status IN ('confirmed','disputed','correction_requested') THEN
      v_actor := app.current_membership_id();
      SELECT e.membership_id INTO v_emp_membership
      FROM hr.employee e WHERE e.id = NEW.employee_id;
      IF v_actor IS NOT NULL AND v_actor = v_emp_membership THEN
        RAISE EXCEPTION 'Un collaborateur ne peut pas confirmer ni contester ses propres heures'
          USING ERRCODE = 'JB042';
      END IF;
    END IF;
    IF NEW.status = 'closed' THEN NEW.closed_at := COALESCE(NEW.closed_at, now()); END IF;
    IF NEW.status = 'confirmed' THEN NEW.confirmed_at := COALESCE(NEW.confirmed_at, now()); END IF;
  END IF;
  RETURN NEW;
END $$;

-- Des heures confirmées ne se corrigent plus : le responsable doit d'abord rouvrir la déclaration.
CREATE OR REPLACE FUNCTION worktime.guard_time_entry_version() RETURNS trigger
LANGUAGE plpgsql AS
$$
DECLARE v_status text; v_emp_membership uuid;
BEGIN
  SELECT te.status, e.membership_id INTO v_status, v_emp_membership
  FROM worktime.time_entry te JOIN hr.employee e ON e.id = te.employee_id
  WHERE te.id = NEW.time_entry_id;
  IF v_status = 'closed' THEN
    RAISE EXCEPTION 'Déclaration clôturée : nouvelle version interdite' USING ERRCODE = 'JB040';
  END IF;
  IF v_status = 'confirmed' THEN
    RAISE EXCEPTION 'Déclaration confirmée : nouvelle version interdite' USING ERRCODE = 'JB041';
  END IF;
  IF NEW.submitted_by_membership_id IS DISTINCT FROM v_emp_membership
     AND NOT NEW.submitted_on_behalf THEN
    RAISE EXCEPTION 'Version saisie par un tiers : submitted_on_behalf et motif obligatoires'
      USING ERRCODE = 'JB023';
  END IF;
  RETURN NEW;
END $$;

-- Seul chemin d'écriture de la durée, de la plage et du journal d'une déclaration.
CREATE FUNCTION worktime.apply_time_entry_version() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS
$$
BEGIN
  UPDATE worktime.time_entry te
  SET current_version_no = NEW.version_no,
      work_date = (NEW.started_at AT TIME ZONE NEW.timezone)::date,
      started_at = NEW.started_at, ended_at = NEW.ended_at,
      declared_minutes = NEW.worked_minutes, is_cancelled = NEW.is_cancellation,
      status = CASE WHEN te.status IN ('disputed','correction_requested') THEN 'corrected' ELSE te.status END
  WHERE te.id = NEW.time_entry_id AND te.company_id = NEW.company_id;
  INSERT INTO worktime.time_entry_event (company_id, time_entry_id, event_type, version_no, actor_membership_id, comment)
  VALUES (NEW.company_id, NEW.time_entry_id, CASE WHEN NEW.version_no = 1 THEN 'submitted' ELSE 'corrected' END,
          NEW.version_no, NEW.submitted_by_membership_id, NEW.change_reason);
  RETURN NULL;
END $$;
CREATE TRIGGER time_entry_version_apply AFTER INSERT ON worktime.time_entry_version
  FOR EACH ROW EXECUTE FUNCTION worktime.apply_time_entry_version();

-- Moindre privilège. Les droits de clôture seront ouverts avec la clôture elle-même.
REVOKE INSERT, UPDATE, DELETE ON worktime.time_entry FROM jobly_app;
GRANT INSERT (company_id, id, employee_id, work_date, started_at, ended_at) ON worktime.time_entry TO jobly_app;
GRANT UPDATE (status, confirmed_by_membership_id, confirmed_at) ON worktime.time_entry TO jobly_app;
REVOKE INSERT, UPDATE, DELETE ON worktime.time_period FROM jobly_app;
