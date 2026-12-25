-- Up Migration
-- Jobly — 028 Congés et absences : demander, déclarer, décider, annuler.
--
-- Trois fonctions sont les seuls chemins d'écriture : absence.submit_leave, decide_leave et cancel_leave.
-- Une absence est accordée d'emblée si son type est une simple déclaration, ou si elle est saisie par qui peut l'accorder.

ALTER TABLE absence.leave_request
  ADD COLUMN declared boolean NOT NULL DEFAULT false,          -- enregistrée sans accord (réglage du type ce jour-là)
  ADD COLUMN created_by_membership_id uuid NOT NULL,
  ADD CONSTRAINT leave_request_created_by_fkey FOREIGN KEY (company_id, created_by_membership_id)
    REFERENCES platform.membership(company_id, id),
  -- Commence l'après-midi et finit à midi le même jour : rien.
  ADD CONSTRAINT leave_request_half_days CHECK (starts_on < ends_on OR NOT (starts_half_day AND ends_half_day)),
  -- Deux demi-journées du même jour restent possibles.
  ADD CONSTRAINT leave_request_no_overlap EXCLUDE USING gist (company_id WITH =, employee_id WITH =,
    tsrange(starts_on + CASE WHEN starts_half_day THEN interval '12 hours' ELSE interval '0' END,
            ends_on + CASE WHEN ends_half_day THEN interval '12 hours' ELSE interval '24 hours' END) WITH &&)
    WHERE (status IN ('pending','approved'));

-- Chaque étape, avec son auteur.
CREATE TABLE absence.leave_request_event (
  company_id       uuid NOT NULL,
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  leave_request_id uuid NOT NULL,
  event_type       text NOT NULL CHECK (event_type IN ('submitted','declared','recorded','approved','rejected','withdrawn','canceled')),
  actor_membership_id uuid NOT NULL,
  comment          text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (company_id, leave_request_id) REFERENCES absence.leave_request(company_id, id),
  FOREIGN KEY (company_id, actor_membership_id) REFERENCES platform.membership(company_id, id),
  CONSTRAINT leave_event_reason CHECK (event_type NOT IN ('rejected','canceled') OR comment IS NOT NULL)
);
CREATE INDEX ON absence.leave_request_event (company_id, leave_request_id, created_at);
CREATE INDEX ON absence.leave_ledger_entry (leave_request_id) WHERE leave_request_id IS NOT NULL;
CALL app.make_append_only('absence.leave_request_event');
ALTER TABLE absence.leave_request_event ENABLE ROW LEVEL SECURITY;
ALTER TABLE absence.leave_request_event FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON absence.leave_request_event
  USING (company_id = app.current_company()) WITH CHECK (company_id = app.current_company());

-- Jours décomptés : jours choisis par l'entreprise, sans les jours fériés, à la demi-journée.
CREATE FUNCTION absence.count_days(p_company uuid, p_start date, p_end date, p_start_half boolean, p_end_half boolean) RETURNS numeric
LANGUAGE sql STABLE AS
$$
  SELECT COALESCE(sum(GREATEST(
           CASE WHEN h.id IS NULL THEN 1 WHEN h.is_half_day THEN 0.5 ELSE 0 END
           - CASE WHEN p_start_half AND d.day = p_start THEN 0.5 ELSE 0 END
           - CASE WHEN p_end_half AND d.day = p_end THEN 0.5 ELSE 0 END, 0)), 0)
  FROM (SELECT g::date AS day FROM generate_series(p_start::timestamp, p_end::timestamp, interval '1 day') g) d
  JOIN absence.leave_policy p ON p.company_id = p_company AND extract(isodow FROM d.day)::smallint = ANY (p.working_days)
  LEFT JOIN absence.holiday_calendar c ON c.company_id = p_company AND c.establishment_id IS NULL
  LEFT JOIN absence.holiday h ON h.calendar_id = c.id AND h.holiday_on = d.day
$$;

-- Solde moins les demandes en attente, qui réservent leurs jours.
CREATE FUNCTION absence.available_days(p_employee uuid, p_type uuid) RETURNS numeric
LANGUAGE sql STABLE AS
$$
  SELECT COALESCE((SELECT sum(quantity) FROM absence.leave_ledger_entry WHERE employee_id = p_employee AND leave_type_id = p_type), 0)
       - COALESCE((SELECT sum(quantity) FROM absence.leave_request
                   WHERE employee_id = p_employee AND leave_type_id = p_type AND status = 'pending'), 0)
$$;

-- Début trop ancien pour ce type ? Qui gère les soldes (RH, propriétaire) saisit sans limite pour un autre.
CREATE FUNCTION absence.is_too_old(p_actor uuid, p_employee uuid, p_type uuid, p_start date) RETURNS boolean
LANGUAGE sql STABLE AS
$$
  SELECT t.max_days_back IS NOT NULL
     AND p_start < (now() AT TIME ZONE app.safe_timezone(c.default_timezone))::date - t.max_days_back
     AND (e.membership_id IS NOT DISTINCT FROM p_actor OR NOT iam.can(p_actor, 'leave.adjust_balance', e.id))
  FROM absence.leave_type t JOIN platform.company c ON c.id = t.company_id
  JOIN hr.employee e ON e.company_id = t.company_id AND e.id = p_employee
  WHERE t.id = p_type
$$;

CREATE FUNCTION absence.submit_leave(p_employee uuid, p_type uuid, p_start date, p_end date,
  p_start_half boolean, p_end_half boolean, p_comment text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS
$$
DECLARE
  v_company uuid := app.current_company();
  v_actor   uuid := app.current_membership_id();
  v_own     boolean;
  v_owner   boolean := iam.is_owner(v_actor);
  v_type    absence.leave_type;
  v_days    numeric;
  v_direct  boolean;
  v_id      uuid;
BEGIN
  -- Une seule demande à la fois par personne : le solde disponible ne peut pas être promis deux fois.
  SELECT e.membership_id IS NOT DISTINCT FROM v_actor INTO v_own
  FROM hr.employee e WHERE e.company_id = v_company AND e.id = p_employee AND e.status <> 'archived' FOR UPDATE;
  IF v_own IS NULL OR NOT iam.can(v_actor, CASE WHEN v_own THEN 'leave.request' ELSE 'leave.review' END, p_employee) THEN
    RAISE EXCEPTION 'Demande non autorisée' USING ERRCODE = 'JB046';
  END IF;
  SELECT * INTO v_type FROM absence.leave_type WHERE company_id = v_company AND id = p_type AND is_active;
  IF v_type.id IS NULL THEN
    RAISE EXCEPTION 'Type indisponible' USING ERRCODE = 'JB055';
  END IF;
  IF absence.is_too_old(v_actor, p_employee, p_type, p_start) THEN
    RAISE EXCEPTION 'Début trop ancien' USING ERRCODE = 'JB053';
  END IF;
  v_days := absence.count_days(v_company, p_start, p_end, p_start_half, p_end_half);
  IF v_days = 0 THEN
    RAISE EXCEPTION 'Aucun jour décompté' USING ERRCODE = 'JB054';
  END IF;
  IF v_type.requires_balance AND v_type.overdraw = 'block' AND absence.available_days(p_employee, p_type) < v_days THEN
    RAISE EXCEPTION 'Solde insuffisant' USING ERRCODE = 'JB050';
  END IF;

  v_direct := NOT v_type.needs_approval OR NOT v_own OR v_owner;
  INSERT INTO absence.leave_request (company_id, employee_id, leave_type_id, starts_on, ends_on, starts_half_day, ends_half_day,
                                     quantity, comment, status, decided_at, declared, created_by_membership_id)
  VALUES (v_company, p_employee, p_type, p_start, p_end, p_start_half, p_end_half, v_days, p_comment,
          CASE WHEN v_direct THEN 'approved' ELSE 'pending' END, CASE WHEN v_direct THEN now() END, NOT v_type.needs_approval, v_actor)
  RETURNING id INTO v_id;
  INSERT INTO absence.leave_request_event (company_id, leave_request_id, event_type, actor_membership_id, comment)
  VALUES (v_company, v_id, CASE WHEN NOT v_own THEN 'recorded' WHEN NOT v_type.needs_approval THEN 'declared'
                                WHEN v_owner THEN 'recorded' ELSE 'submitted' END, v_actor, p_comment);
  IF v_direct THEN PERFORM absence.take_days(v_id); END IF;
  RETURN v_id;
END $$;

-- Retire du solde les jours d'une absence accordée.
CREATE FUNCTION absence.take_days(p_request uuid) RETURNS void
LANGUAGE sql AS
$$
  INSERT INTO absence.leave_ledger_entry (company_id, employee_id, leave_type_id, entry_type, quantity, effective_on, leave_request_id, created_by_membership_id)
  SELECT r.company_id, r.employee_id, r.leave_type_id, 'taken', -r.quantity, r.starts_on, r.id, app.current_membership_id()
  FROM absence.leave_request r JOIN absence.leave_type t ON t.id = r.leave_type_id
  WHERE r.id = p_request AND t.requires_balance
$$;

-- Une seule étape : responsable direct, RH ou propriétaire. Un refus porte son motif.
CREATE FUNCTION absence.decide_leave(p_request uuid, p_approve boolean, p_comment text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS
$$
DECLARE
  v_actor uuid := app.current_membership_id();
  r       record;
BEGIN
  SELECT lr.company_id, lr.status, lr.employee_id, e.membership_id INTO r
  FROM absence.leave_request lr JOIN hr.employee e ON e.id = lr.employee_id
  WHERE lr.company_id = app.current_company() AND lr.id = p_request FOR UPDATE OF lr;
  IF r IS NULL OR NOT iam.can(v_actor, 'leave.review', r.employee_id) THEN
    RAISE EXCEPTION 'Décision non autorisée' USING ERRCODE = 'JB046';
  END IF;
  IF r.membership_id = v_actor AND NOT iam.is_owner(v_actor) THEN
    RAISE EXCEPTION 'Nul ne décide de sa propre demande' USING ERRCODE = 'JB056';
  END IF;
  IF r.status <> 'pending' THEN
    RAISE EXCEPTION 'Demande déjà traitée' USING ERRCODE = 'JB052';
  END IF;
  UPDATE absence.leave_request
  SET status = CASE WHEN p_approve THEN 'approved' ELSE 'rejected' END, decision_comment = p_comment, decided_at = now()
  WHERE id = p_request;
  INSERT INTO absence.leave_request_event (company_id, leave_request_id, event_type, actor_membership_id, comment)
  VALUES (r.company_id, p_request, CASE WHEN p_approve THEN 'approved' ELSE 'rejected' END, v_actor, p_comment);
  IF p_approve THEN PERFORM absence.take_days(p_request); END IF;
END $$;

-- L'intéressé retire une demande en attente, ou annule ce qu'il a enregistré lui-même sans accord. Une absence
-- accordée s'annule par qui peut l'accorder. Les jours sont rendus, l'historique reste.
CREATE FUNCTION absence.cancel_leave(p_request uuid, p_reason text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS
$$
DECLARE
  v_actor uuid := app.current_membership_id();
  v_next  text;
  r       record;
BEGIN
  SELECT lr.*, e.membership_id INTO r
  FROM absence.leave_request lr JOIN hr.employee e ON e.id = lr.employee_id
  WHERE lr.company_id = app.current_company() AND lr.id = p_request FOR UPDATE OF lr;
  IF r.id IS NULL OR NOT iam.can(v_actor, CASE WHEN r.membership_id = v_actor THEN 'leave.request' ELSE 'leave.review' END, r.employee_id) THEN
    RAISE EXCEPTION 'Annulation non autorisée' USING ERRCODE = 'JB046';
  END IF;
  IF r.membership_id = v_actor AND r.status = 'pending' THEN
    v_next := 'withdrawn';
  ELSIF r.status = 'approved' AND (r.membership_id IS DISTINCT FROM v_actor OR iam.is_owner(v_actor)
                                   OR (r.declared AND r.created_by_membership_id = v_actor)) THEN
    v_next := 'canceled';
  ELSE
    RAISE EXCEPTION 'Annulation impossible dans cet état' USING ERRCODE = 'JB052';
  END IF;
  UPDATE absence.leave_request SET status = v_next, decided_at = now() WHERE id = p_request;
  INSERT INTO absence.leave_request_event (company_id, leave_request_id, event_type, actor_membership_id, comment)
  VALUES (r.company_id, p_request, v_next, v_actor, p_reason);
  INSERT INTO absence.leave_ledger_entry (company_id, employee_id, leave_type_id, entry_type, quantity, effective_on, leave_request_id, reason, created_by_membership_id)
  SELECT r.company_id, r.employee_id, r.leave_type_id, 'reversal', -sum(quantity), r.starts_on, r.id, p_reason, v_actor
  FROM absence.leave_ledger_entry WHERE leave_request_id = p_request HAVING sum(quantity) <> 0;
END $$;

-- Moindre privilège : hors de ces fonctions, un utilisateur n'écrit au grand livre que des corrections.
CREATE POLICY user_adjustments ON absence.leave_ledger_entry AS RESTRICTIVE FOR INSERT TO jobly_app
  WITH CHECK (entry_type = 'adjustment' AND leave_request_id IS NULL);
REVOKE INSERT, UPDATE, DELETE ON absence.leave_request, absence.leave_approval_rule, absence.leave_approval_step FROM jobly_app;
GRANT SELECT ON absence.leave_request_event TO jobly_app;
REVOKE ALL ON FUNCTION absence.take_days(uuid), absence.submit_leave(uuid, uuid, date, date, boolean, boolean, text),
  absence.decide_leave(uuid, boolean, text), absence.cancel_leave(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION absence.submit_leave(uuid, uuid, date, date, boolean, boolean, text),
  absence.decide_leave(uuid, boolean, text), absence.cancel_leave(uuid, text) TO jobly_app;
