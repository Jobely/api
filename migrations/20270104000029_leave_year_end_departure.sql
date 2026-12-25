-- Up Migration
-- Jobly — 029 Congés et absences : fin d'année et départ d'un collaborateur.
--
-- Fin d'année : tout est reporté, sans aucune écriture. Retirer des jours est toujours une décision de l'entreprise
-- (absence.limit_carry_over), jamais une tâche automatique.
-- Départ : le solde final s'écrit avec l'archivage, dans la même transaction (déclencheur sur hr.employee).

ALTER TABLE absence.leave_ledger_entry
  ADD COLUMN is_departure boolean NOT NULL DEFAULT false,   -- correction calculée au départ, ou son annulation
  ADD CONSTRAINT leave_ledger_departure CHECK (NOT is_departure OR entry_type = 'adjustment'),
  ADD CONSTRAINT leave_ledger_expiry_reason CHECK (entry_type <> 'expiry' OR reason IS NOT NULL);
DROP POLICY user_adjustments ON absence.leave_ledger_entry;
CREATE POLICY user_adjustments ON absence.leave_ledger_entry AS RESTRICTIVE FOR INSERT TO jobly_app
  WITH CHECK (entry_type = 'adjustment' AND leave_request_id IS NULL AND NOT is_departure);

-- ------------------------------------------------------------------ fin d'année
-- L'année est finie à l'heure de l'entreprise, et décembre est crédité.
CREATE FUNCTION absence.year_ended(p_year integer, p_type uuid) RETURNS boolean
LANGUAGE sql STABLE AS
$$
  SELECT (now() AT TIME ZONE app.safe_timezone(c.default_timezone))::date > make_date(p_year, 12, 31)
     AND (t.credited_until IS NULL OR t.credited_until >= make_date(p_year, 12, 31))
  FROM absence.leave_type t JOIN platform.company c ON c.id = t.company_id
  WHERE t.company_id = app.current_company() AND t.id = p_type
$$;

-- Solde au 31 décembre, et jours au-delà du maximum à garder. Jamais plus que le solde actuel : des jours déjà
-- retirés autrement ne le sont pas deux fois.
CREATE FUNCTION absence.year_end(p_year integer, p_type uuid, p_keep numeric)
RETURNS TABLE (employee_id uuid, days numeric, excess numeric)
LANGUAGE sql STABLE AS
$$
  SELECT e.id, b.days, CASE WHEN p_keep IS NULL THEN 0 ELSE GREATEST(LEAST(b.days - p_keep, b.now), 0) END
  FROM hr.employee e
  CROSS JOIN LATERAL (
    SELECT COALESCE(sum(l.quantity) FILTER (WHERE l.effective_on <= make_date(p_year, 12, 31)), 0) AS days,
           COALESCE(sum(l.quantity), 0) AS now
    FROM absence.leave_ledger_entry l
    WHERE l.company_id = e.company_id AND l.employee_id = e.id AND l.leave_type_id = p_type) b
  WHERE e.company_id = app.current_company() AND e.status <> 'archived'
    AND (e.hired_on IS NULL OR e.hired_on <= make_date(p_year, 12, 31))
$$;

CREATE FUNCTION absence.limit_carry_over(p_year integer, p_type uuid, p_keep numeric, p_employees uuid[], p_reason text) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS
$$
DECLARE
  v_company uuid := app.current_company();
  v_actor   uuid := app.current_membership_id();
  v_rows    integer;
BEGIN
  IF NOT iam.can_company(v_actor, 'leave.adjust_balance') THEN
    RAISE EXCEPTION 'Retrait non autorisé' USING ERRCODE = 'JB046';
  END IF;
  IF p_keep IS NULL OR p_keep < 0 THEN
    RAISE EXCEPTION 'Maximum attendu' USING ERRCODE = '22023';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM absence.leave_type WHERE company_id = v_company AND id = p_type AND requires_balance AND is_active) THEN
    RAISE EXCEPTION 'Type indisponible' USING ERRCODE = 'JB055';
  END IF;
  IF absence.year_ended(p_year, p_type) IS NOT TRUE THEN
    RAISE EXCEPTION 'Année non terminée' USING ERRCODE = 'JB057';
  END IF;
  -- Même verrou que les demandes : deux retraits simultanés ne peuvent pas compter deux fois les mêmes jours.
  PERFORM 1 FROM hr.employee WHERE company_id = v_company AND id = ANY (p_employees) ORDER BY id FOR UPDATE;
  INSERT INTO absence.leave_ledger_entry (company_id, employee_id, leave_type_id, entry_type, quantity, effective_on, reason, created_by_membership_id)
  SELECT v_company, y.employee_id, p_type, 'expiry', -y.excess, make_date(p_year, 12, 31), p_reason, v_actor
  FROM absence.year_end(p_year, p_type, p_keep) y WHERE y.employee_id = ANY (p_employees) AND y.excess > 0;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  RETURN v_rows;
END $$;

-- ------------------------------------------------------------------ départ
-- Part d'un crédit mensuel pour les jours de présence, à la demi-journée.
CREATE FUNCTION absence.month_share(p_days numeric, p_present integer, p_whole integer) RETURNS numeric
LANGUAGE sql IMMUTABLE AS
$$ SELECT CASE WHEN p_present <= 0 THEN 0 WHEN p_present >= p_whole THEN p_days ELSE round(p_days * p_present / p_whole * 2) / 2 END $$;

-- Ce que le départ change au solde, en plus des absences annulées : mois en cours au prorata, crédit reçu pour des
-- jours d'après le départ, fin d'une absence commencée avant et finissant après.
CREATE FUNCTION absence.departure_correction(p_employee uuid, p_left date) RETURNS TABLE (leave_type_id uuid, days numeric)
LANGUAGE sql STABLE AS
$$
  WITH e AS (SELECT id, company_id, hired_on FROM hr.employee WHERE company_id = app.current_company() AND id = p_employee),
  parts AS (
    SELECT t.id AS type_id,
           absence.month_share(t.days_per_month, LEAST(p_left, d.last) - GREATEST(d.first, e.hired_on) + 1, d.last - d.first + 1) AS days
    FROM e JOIN absence.leave_type t ON t.company_id = e.company_id AND t.is_active AND t.days_per_month IS NOT NULL
    CROSS JOIN LATERAL generate_series((t.credited_until + 1)::timestamp, p_left::timestamp, interval '1 month') g
    CROSS JOIN LATERAL (SELECT g::date AS first, (g + interval '1 month')::date - 1 AS last) d
    UNION ALL
    SELECT l.leave_type_id, absence.month_share(l.quantity, p_left - d.first + 1, l.effective_on - d.first + 1) - l.quantity
    FROM e JOIN absence.leave_ledger_entry l ON l.company_id = e.company_id AND l.employee_id = e.id
    CROSS JOIN LATERAL (SELECT GREATEST(date_trunc('month', l.effective_on)::date, e.hired_on) AS first) d
    WHERE l.entry_type = 'accrual' AND l.effective_on > p_left
    UNION ALL
    SELECT r.leave_type_id, GREATEST(r.quantity - absence.count_days(r.company_id, r.starts_on, p_left, r.starts_half_day, false), 0)
    FROM e JOIN absence.leave_request r ON r.company_id = e.company_id AND r.employee_id = e.id
    WHERE r.status = 'approved' AND r.starts_on <= p_left AND r.ends_on > p_left
      AND EXISTS (SELECT 1 FROM absence.leave_ledger_entry l WHERE l.leave_request_id = r.id)
  )
  SELECT type_id, sum(days) FROM parts GROUP BY type_id HAVING sum(days) <> 0
$$;

-- Demandes en attente et absences d'après le départ : annulées avec lui.
CREATE FUNCTION absence.departure_cancels(p_employee uuid, p_left date) RETURNS SETOF absence.leave_request
LANGUAGE sql STABLE AS
$$
  SELECT * FROM absence.leave_request
  WHERE company_id = app.current_company() AND employee_id = p_employee
    AND (status = 'pending' OR (status = 'approved' AND starts_on > p_left))
$$;

-- Sans date de départ, la personne n'avait pas commencé.
CREATE FUNCTION absence.settle_departure() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS
$$
DECLARE
  v_actor uuid := app.current_membership_id();
  v_left  date;
  v_zone  text;
  r       absence.leave_request;
BEGIN
  IF v_actor IS NULL THEN RETURN NULL; END IF;   -- maintenance de la base : aucun auteur à inscrire
  IF NEW.status = 'archived' THEN
    v_left := COALESCE(NEW.left_on, NEW.hired_on - 1);
    -- Avant les annulations : elles rendent leurs propres jours.
    INSERT INTO absence.leave_ledger_entry (company_id, employee_id, leave_type_id, entry_type, quantity, effective_on, reason, created_by_membership_id, is_departure)
    SELECT NEW.company_id, NEW.id, c.leave_type_id, 'adjustment', c.days, v_left, 'Départ', v_actor, true
    FROM absence.departure_correction(NEW.id, v_left) c;
    FOR r IN SELECT * FROM absence.departure_cancels(NEW.id, v_left) LOOP
      UPDATE absence.leave_request SET status = 'canceled', decided_at = now() WHERE id = r.id;
      INSERT INTO absence.leave_request_event (company_id, leave_request_id, event_type, actor_membership_id, comment)
      VALUES (r.company_id, r.id, 'canceled', v_actor, 'Départ');
      INSERT INTO absence.leave_ledger_entry (company_id, employee_id, leave_type_id, entry_type, quantity, effective_on, leave_request_id, reason, created_by_membership_id)
      SELECT r.company_id, r.employee_id, r.leave_type_id, 'reversal', -sum(quantity), r.starts_on, r.id, 'Départ', v_actor
      FROM absence.leave_ledger_entry WHERE leave_request_id = r.id HAVING sum(quantity) <> 0;
    END LOOP;
  ELSE
    -- Réintégré le mois même : le départ est annulé, le mois sera crédité en entier. Plus tard, son solde de départ reste.
    SELECT app.safe_timezone(default_timezone) INTO v_zone FROM platform.company WHERE id = NEW.company_id;
    IF date_trunc('month', OLD.archived_at AT TIME ZONE v_zone) = date_trunc('month', now() AT TIME ZONE v_zone) THEN
      INSERT INTO absence.leave_ledger_entry (company_id, employee_id, leave_type_id, entry_type, quantity, effective_on, reason, created_by_membership_id, is_departure)
      SELECT NEW.company_id, NEW.id, l.leave_type_id, 'adjustment', -sum(l.quantity), max(l.effective_on), 'Départ annulé', v_actor, true
      FROM absence.leave_ledger_entry l
      WHERE l.employee_id = NEW.id AND l.is_departure AND l.created_at >= OLD.archived_at
      GROUP BY l.leave_type_id HAVING sum(l.quantity) <> 0;
    END IF;
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER employee_departure AFTER UPDATE OF status ON hr.employee
  FOR EACH ROW WHEN ((OLD.status = 'archived') IS DISTINCT FROM (NEW.status = 'archived'))
  EXECUTE FUNCTION absence.settle_departure();

REVOKE ALL ON FUNCTION absence.settle_departure(), absence.limit_carry_over(integer, uuid, numeric, uuid[], text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION absence.limit_carry_over(integer, uuid, numeric, uuid[], text) TO jobly_app;
