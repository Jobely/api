-- Up Migration
-- Jobly — 027 Congés et absences : types, jours fériés, soldes.
--
-- Principe : Jobely propose et avertit, l'entreprise décide. Chaque type d'absence porte ses réglages ;
-- aucun n'est imposé.

ALTER TABLE absence.leave_type
  DROP COLUMN accrual_rule,   -- jamais utilisée ; remplacée par des colonnes contrôlées
  ADD COLUMN needs_approval  boolean NOT NULL DEFAULT true,   -- false : simple déclaration (maladie)
  ADD COLUMN overdraw        text NOT NULL DEFAULT 'warn' CHECK (overdraw IN ('warn','block')),
  ADD COLUMN days_per_month  numeric(5,2) CHECK (days_per_month > 0 AND days_per_month <= 31),   -- NULL : pas de crédit automatique
  ADD COLUMN credited_until  date,                            -- dernier mois crédité (son dernier jour)
  ADD COLUMN max_days_back   integer CHECK (max_days_back BETWEEN 0 AND 366),   -- NULL : sans limite ; 0 : à partir d'aujourd'hui
  ADD COLUMN is_confidential boolean NOT NULL DEFAULT true,   -- le responsable voit « absent », sans le type
  ADD COLUMN sort_order      integer NOT NULL DEFAULT 100,
  ADD CONSTRAINT leave_type_credit_needs_balance CHECK (days_per_month IS NULL OR requires_balance);
CREATE UNIQUE INDEX leave_type_active_name ON absence.leave_type (company_id, lower(name)) WHERE is_active;

-- Jours décomptés d'un congé (1 = lundi … 7 = dimanche).
CREATE TABLE absence.leave_policy (
  company_id   uuid PRIMARY KEY REFERENCES platform.company(id),
  working_days smallint[] NOT NULL DEFAULT '{1,2,3,4,5,6}'
               CHECK (cardinality(working_days) BETWEEN 1 AND 7 AND working_days <@ '{1,2,3,4,5,6,7}'::smallint[]),
  updated_at   timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE absence.leave_policy ENABLE ROW LEVEL SECURITY;
ALTER TABLE absence.leave_policy FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON absence.leave_policy
  USING (company_id = app.current_company()) WITH CHECK (company_id = app.current_company());
CREATE TRIGGER set_updated_at BEFORE UPDATE ON absence.leave_policy FOR EACH ROW EXECUTE FUNCTION app.set_updated_at();

-- Un seul calendrier général par entreprise ; ceux des établissements viendront plus tard.
CREATE UNIQUE INDEX holiday_calendar_general ON absence.holiday_calendar (company_id) WHERE establishment_id IS NULL;

-- Valeurs PROPOSÉES par pays, modifiables par chaque entreprise. Togo : à faire confirmer par un juriste.
CREATE TABLE absence.country_default (
  country_code        char(2) PRIMARY KEY,
  paid_days_per_month numeric(5,2) NOT NULL CHECK (paid_days_per_month > 0)
);
INSERT INTO absence.country_default VALUES ('TG', 2.5);

-- Point de départ de chaque entreprise.
CREATE FUNCTION absence.seed_company(p_company uuid) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public AS
$$
  INSERT INTO absence.leave_policy (company_id) VALUES (p_company) ON CONFLICT DO NOTHING;
  INSERT INTO absence.holiday_calendar (company_id, name, country_code)
  SELECT id, 'Jours fériés', country_code FROM platform.company WHERE id = p_company ON CONFLICT DO NOTHING;
  INSERT INTO absence.leave_type (company_id, code, name, is_paid, requires_balance, needs_approval, max_days_back, is_confidential, sort_order, days_per_month)
  SELECT p_company, v.code, v.name, v.is_paid, v.balance, v.approval, v.days_back, v.confidential, v.pos,
         CASE WHEN v.code = 'paid' THEN (SELECT d.paid_days_per_month FROM absence.country_default d
                                         JOIN platform.company c ON c.country_code = d.country_code WHERE c.id = p_company) END
  FROM (VALUES
    ('paid',       'Congé payé',          true,  true,  true,  0,    true,  10),
    ('permission', 'Permission',          true,  false, true,  0,    false, 20),   -- courte absence, un jour ou plusieurs
    ('sick',       'Maladie',             true,  false, false, 31,   true,  30),   -- déclaration, sans justificatif
    ('family',     'Événement familial',  true,  false, true,  31,   true,  40),
    ('unpaid',     'Congé sans solde',    false, false, true,  0,    true,  50),
    ('maternity',  'Maternité',           true,  false, true,  31,   true,  60),
    ('paternity',  'Paternité',           true,  false, true,  31,   true,  70)
  ) AS v (code, name, is_paid, balance, approval, days_back, confidential, pos)
  ON CONFLICT DO NOTHING;
$$;

-- Quand un crédit automatique démarre (ou reprend), le premier mois crédité est le mois en cours, à sa fin.
CREATE FUNCTION absence.start_credit() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS
$$
BEGIN
  IF NEW.days_per_month IS NULL OR NOT NEW.is_active THEN
    NEW.credited_until := NULL;
  ELSIF NEW.credited_until IS NULL THEN
    SELECT date_trunc('month', now() AT TIME ZONE app.safe_timezone(c.default_timezone))::date - 1
    INTO NEW.credited_until FROM platform.company c WHERE c.id = NEW.company_id;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER leave_type_credit BEFORE INSERT OR UPDATE ON absence.leave_type
  FOR EACH ROW EXECUTE FUNCTION absence.start_credit();

CREATE FUNCTION absence.seed_new_company() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS
$$ BEGIN PERFORM absence.seed_company(NEW.id); RETURN NULL; END $$;
CREATE TRIGGER company_seed_leave AFTER INSERT ON platform.company
  FOR EACH ROW EXECUTE FUNCTION absence.seed_new_company();
SELECT absence.seed_company(id) FROM platform.company;

-- Un seul crédit par personne, type et mois, même si la tâche tourne deux fois.
CREATE UNIQUE INDEX leave_ledger_one_credit ON absence.leave_ledger_entry (employee_id, leave_type_id, effective_on)
  WHERE entry_type = 'accrual';

-- Solde insuffisant : bloqué seulement si l'entreprise l'a choisi pour ce type. Corrections : par une autre
-- personne, sauf le propriétaire. Crédits : par la tâche automatique, jamais par un utilisateur.
-- Codes JB050 et JB051 : JB030 et JB031 appartiennent aux abonnements.
CREATE OR REPLACE FUNCTION absence.guard_ledger() RETURNS trigger
LANGUAGE plpgsql AS
$$
DECLARE v_blocks boolean; v_balance numeric; v_actor uuid := app.current_membership_id();
BEGIN
  IF v_actor IS NOT NULL AND (NEW.entry_type = 'accrual' OR NEW.created_by_membership_id IS DISTINCT FROM v_actor) THEN
    RAISE EXCEPTION 'Mouvement réservé à la tâche automatique ou sans auteur' USING ERRCODE = '42501';
  END IF;
  IF NEW.entry_type = 'adjustment' AND v_actor IS NOT NULL AND NOT iam.is_owner(v_actor)
     AND EXISTS (SELECT 1 FROM hr.employee e WHERE e.id = NEW.employee_id AND e.membership_id = v_actor) THEN
    RAISE EXCEPTION 'Nul ne corrige son propre solde' USING ERRCODE = 'JB051';
  END IF;
  IF NEW.entry_type = 'taken' AND NEW.quantity < 0 THEN
    SELECT lt.requires_balance AND lt.overdraw = 'block' INTO v_blocks
    FROM absence.leave_type lt WHERE lt.company_id = NEW.company_id AND lt.id = NEW.leave_type_id;
    IF COALESCE(v_blocks, false) THEN
      PERFORM pg_advisory_xact_lock(hashtextextended(NEW.employee_id::text || NEW.leave_type_id::text, 0));
      SELECT COALESCE(sum(quantity), 0) INTO v_balance
      FROM absence.leave_ledger_entry
      WHERE employee_id = NEW.employee_id AND leave_type_id = NEW.leave_type_id;
      IF v_balance + NEW.quantity < 0 THEN
        RAISE EXCEPTION 'Solde insuffisant' USING ERRCODE = 'JB050';
      END IF;
    END IF;
  END IF;
  RETURN NEW;
END $$;

-- Crédite les mois terminés (heure de l'entreprise) et rattrape une panne. Seuls les collaborateurs présents à ce
-- moment sont crédités ; arrivée en cours de mois : au prorata, arrondi à la demi-journée.
CREATE FUNCTION absence.credit_leave() RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS
$$
DECLARE t record; v_end date; v_start date; v_rows integer; v_total integer := 0;
BEGIN
  FOR t IN
    SELECT lt.id, lt.company_id, lt.days_per_month, lt.credited_until,
           date_trunc('month', now() AT TIME ZONE app.safe_timezone(c.default_timezone))::date - 1 AS last_ended
    FROM absence.leave_type lt JOIN platform.company c ON c.id = lt.company_id
    WHERE c.status = 'active' AND lt.is_active AND lt.days_per_month IS NOT NULL
      AND lt.credited_until < date_trunc('month', now() AT TIME ZONE app.safe_timezone(c.default_timezone))::date - 1
    FOR UPDATE OF lt SKIP LOCKED
  LOOP
    v_end := t.credited_until;
    WHILE v_end < t.last_ended LOOP
      v_start := v_end + 1;
      v_end := (v_start + interval '1 month')::date - 1;
      INSERT INTO absence.leave_ledger_entry (company_id, employee_id, leave_type_id, entry_type, quantity, effective_on)
      SELECT e.company_id, e.id, t.id, 'accrual', q.days, v_end
      FROM hr.employee e
      CROSS JOIN LATERAL (SELECT CASE WHEN e.hired_on IS NULL OR e.hired_on <= v_start THEN t.days_per_month
        ELSE round(t.days_per_month * (v_end - e.hired_on + 1) / (v_end - v_start + 1) * 2) / 2 END AS days) q
      WHERE e.company_id = t.company_id AND e.status <> 'archived'
        AND (e.hired_on IS NULL OR e.hired_on <= v_end) AND q.days > 0
      ON CONFLICT DO NOTHING;
      GET DIAGNOSTICS v_rows = ROW_COUNT;
      v_total := v_total + v_rows;
    END LOOP;
    UPDATE absence.leave_type SET credited_until = v_end WHERE id = t.id;
  END LOOP;
  RETURN v_total;
END $$;

-- Moindre privilège : un type se désactive, il ne se supprime pas ; le suivi des crédits n'appartient qu'à la base.
REVOKE INSERT, UPDATE, DELETE ON absence.leave_type FROM jobly_app;
GRANT INSERT (company_id, code, name, is_paid, requires_balance, needs_approval, overdraw, days_per_month, max_days_back, is_confidential),
      UPDATE (name, is_paid, requires_balance, needs_approval, overdraw, days_per_month, max_days_back, is_confidential, is_active)
  ON absence.leave_type TO jobly_app;
GRANT SELECT, UPDATE (working_days) ON absence.leave_policy TO jobly_app;
REVOKE INSERT, UPDATE, DELETE ON absence.holiday_calendar FROM jobly_app;
REVOKE DELETE ON absence.leave_request FROM jobly_app;
REVOKE ALL ON FUNCTION absence.seed_company(uuid), absence.seed_new_company(), absence.start_credit(), absence.credit_leave() FROM PUBLIC;
GRANT USAGE ON SCHEMA absence TO jobly_scheduler;
GRANT EXECUTE ON FUNCTION absence.credit_leave() TO jobly_scheduler;
