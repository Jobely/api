-- Up Migration
-- Jobly — 036 Notifications, lot 3 : choix de chacun et rappels de l'entreprise.
--
-- Une catégorie coupée ne fait plus sonner le téléphone ; la notification reste dans l'application, pour ne rien manquer.
-- Les rappels sont désactivés au départ. Ils conseillent : aucun ne bloque ni ne modifie une déclaration, une demande ou un mois.

ALTER TABLE platform.membership
  ADD COLUMN muted_notifications text[] NOT NULL DEFAULT '{}'
    CHECK (muted_notifications <@ ARRAY['hours','leave','pay','team','reminder'] AND array_position(muted_notifications, NULL) IS NULL);

ALTER TABLE platform.notification
  DROP CONSTRAINT notification_known_kind,
  ADD CONSTRAINT notification_known_kind CHECK (kind IN (
    'hours.to_review','hours.disputed','hours.correction_requested','hours.entered_for_you','hours.changed_for_you',
    'leave.requested','leave.declared','leave.withdrawn','leave.approved','leave.rejected','leave.cancelled','leave.entered_for_you',
    'pay.prepared','pay.validated','pay.payout',
    'team.manager_changed','team.member_assigned','team.role_granted','team.invitation_accepted',
    'reminder.hours_missing','reminder.hours_to_review','reminder.leave_to_review','reminder.month_to_close'));

-- Réglages de l'entreprise ; sans ligne : aucun rappel.
CREATE TABLE platform.reminder_setting (
  company_id        uuid PRIMARY KEY REFERENCES platform.company(id),
  hours             text NOT NULL DEFAULT 'off' CHECK (hours IN ('off','daily','weekly')),
  review_after_days smallint CHECK (review_after_days BETWEEN 1 AND 30),  -- NULL : pas de rappel
  close_day         smallint CHECK (close_day BETWEEN 1 AND 28),          -- NULL : pas de rappel
  send_hour         smallint NOT NULL DEFAULT 9 CHECK (send_hour BETWEEN 7 AND 19), -- heure de l'entreprise
  last_run_on       date,                                                 -- suivi des envois, tenu par la base
  hours_reminded_on date,
  month_reminded    date,
  updated_at        timestamptz NOT NULL DEFAULT now()
);
-- Personnes qui ne comptent pas leurs heures : jamais de rappel d'heures.
CREATE TABLE platform.reminder_exclusion (
  company_id  uuid NOT NULL REFERENCES platform.reminder_setting(company_id),
  employee_id uuid NOT NULL,
  PRIMARY KEY (company_id, employee_id),
  FOREIGN KEY (company_id, employee_id) REFERENCES hr.employee(company_id, id)
);
ALTER TABLE platform.reminder_setting ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform.reminder_setting FORCE ROW LEVEL SECURITY;
ALTER TABLE platform.reminder_exclusion ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform.reminder_exclusion FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON platform.reminder_setting USING (company_id = app.current_company());
CREATE POLICY tenant_isolation ON platform.reminder_exclusion USING (company_id = app.current_company());
REVOKE ALL ON platform.reminder_setting, platform.reminder_exclusion FROM jobly_app, jobly_payroll;
GRANT SELECT ON platform.reminder_setting, platform.reminder_exclusion TO jobly_app;

-- ------------------------------------------------------------------ choix de chacun
CREATE FUNCTION platform.mute_notifications(p_categories text[]) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS
$$
BEGIN
  UPDATE platform.membership SET muted_notifications = p_categories
  WHERE id = app.current_membership_id() AND company_id = app.current_company();
  IF NOT FOUND THEN RAISE EXCEPTION 'Préférences hors contexte' USING ERRCODE = '42501'; END IF;
  -- Ce qui attendait le matin ne doit plus sonner non plus.
  DELETE FROM platform.push_delivery d USING platform.notification n
  WHERE n.id = d.notification_id AND n.membership_id = app.current_membership_id() AND split_part(n.kind, '.', 1) = ANY (p_categories);
END $$;

CREATE OR REPLACE FUNCTION platform.queue_push() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS
$$
BEGIN
  INSERT INTO platform.push_delivery (family, notification_id)
  SELECT d.family, NEW.id FROM platform.push_device d JOIN platform.membership m ON m.id = d.membership_id
  WHERE d.membership_id = NEW.membership_id AND split_part(NEW.kind, '.', 1) <> ALL (m.muted_notifications);
  RETURN NULL;
END $$;

-- ------------------------------------------------------------------ réglages de l'entreprise
CREATE FUNCTION platform.can_set_reminders(p_membership uuid) RETURNS boolean
LANGUAGE sql STABLE AS
$$ SELECT iam.can_company(p_membership, 'company.settings.manage') OR iam.can_company(p_membership, 'attendance.close_period') $$;

-- Un réglage enregistré après l'heure d'envoi ne vaut qu'à partir du lendemain : rien ne part au moment où l'on enregistre.
CREATE FUNCTION platform.set_reminders(p_hours text, p_review_after_days integer, p_close_day integer, p_send_hour integer, p_excluded uuid[]) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS
$$
DECLARE v_company uuid := app.current_company(); v_local timestamp; v_done date;
BEGIN
  IF platform.can_set_reminders(app.current_membership_id()) IS NOT TRUE THEN
    RAISE EXCEPTION 'Réglage non autorisé' USING ERRCODE = '42501';
  END IF;
  SELECT now() AT TIME ZONE app.safe_timezone(c.default_timezone) INTO STRICT v_local FROM platform.company c WHERE c.id = v_company;
  v_done := v_local::date - CASE WHEN extract(hour FROM v_local) >= p_send_hour THEN 0 ELSE 1 END;
  INSERT INTO platform.reminder_setting AS s (company_id, hours, review_after_days, close_day, send_hour, last_run_on, hours_reminded_on)
  VALUES (v_company, p_hours, p_review_after_days, p_close_day, p_send_hour, v_done, v_done)
  ON CONFLICT (company_id) DO UPDATE SET hours = excluded.hours, review_after_days = excluded.review_after_days, close_day = excluded.close_day,
    send_hour = excluded.send_hour, updated_at = now(), last_run_on = greatest(s.last_run_on, excluded.last_run_on),
    hours_reminded_on = CASE WHEN s.hours = excluded.hours THEN s.hours_reminded_on ELSE excluded.hours_reminded_on END;
  DELETE FROM platform.reminder_exclusion WHERE company_id = v_company;
  INSERT INTO platform.reminder_exclusion (company_id, employee_id) SELECT DISTINCT v_company, unnest(p_excluded);
END $$;

-- ------------------------------------------------------------------ envoi
-- Même règle que platform.reviewers_of (034), sans contexte d'utilisateur : p_author est celui qui a saisi.
CREATE FUNCTION platform.reviewers_for(p_company uuid, p_author uuid, p_employee uuid, p_permission text) RETURNS uuid[]
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS
$$
DECLARE v_self uuid; v_manager uuid;
BEGIN
  SELECT e.membership_id INTO v_self FROM hr.employee e WHERE e.company_id = p_company AND e.id = p_employee;
  IF NOT FOUND THEN RETURN '{}'; END IF;
  SELECT m.id INTO v_manager
  FROM org.reporting_line l
  JOIN hr.employee b ON b.id = l.manager_employee_id AND b.company_id = l.company_id
  JOIN platform.membership m ON m.id = b.membership_id AND m.company_id = l.company_id AND m.status = 'active'
  WHERE l.company_id = p_company AND l.employee_id = p_employee AND l.valid_during @> current_date
    AND m.id IS DISTINCT FROM p_author AND iam.can(m.id, p_permission, p_employee);
  IF v_manager IS NOT NULL THEN RETURN ARRAY[v_manager]; END IF;
  RETURN ARRAY(SELECT m.id FROM platform.membership m
               WHERE m.company_id = p_company AND m.status = 'active' AND m.id IS DISTINCT FROM v_self AND m.id IS DISTINCT FROM p_author
                 AND iam.can(m.id, p_permission, p_employee));
END $$;
CREATE OR REPLACE FUNCTION platform.reviewers_of(p_employee uuid, p_permission text) RETURNS uuid[]
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS
$$ SELECT platform.reviewers_for(app.current_company(), app.current_membership_id(), p_employee, p_permission) $$;

-- Jours où des heures étaient attendues, sans déclaration ni absence. Une déclaration annulée (0 h) est une réponse.
CREATE FUNCTION platform.days_without_hours(p_company uuid, p_from date, p_to date) RETURNS TABLE (membership_id uuid, days date[])
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS
$$
  WITH day AS MATERIALIZED (
    SELECT g::date AS d FROM generate_series(p_from::timestamp, p_to::timestamp, interval '1 day') g
    WHERE absence.count_days(p_company, g::date, g::date, false, false) > 0
      AND NOT EXISTS (SELECT FROM worktime.time_period p WHERE p.company_id = p_company AND p.status = 'closed' AND p.period @> g::date)),
  person AS MATERIALIZED (
    SELECT e.id, m.id AS membership_id, e.left_on,
           greatest(e.hired_on, (m.activated_at AT TIME ZONE app.safe_timezone(c.default_timezone))::date) AS since
    FROM hr.employee e
    JOIN platform.membership m ON m.id = e.membership_id AND m.company_id = e.company_id AND m.status = 'active'
    JOIN platform.company c ON c.id = e.company_id
    WHERE e.company_id = p_company AND e.status = 'active' AND iam.can(m.id, 'attendance.submit', e.id)
      AND NOT EXISTS (SELECT FROM platform.reminder_exclusion x WHERE x.company_id = p_company AND x.employee_id = e.id))
  SELECT p.membership_id, array_agg(day.d ORDER BY day.d)
  FROM person p JOIN day ON (p.since IS NULL OR day.d >= p.since) AND (p.left_on IS NULL OR day.d <= p.left_on)
  WHERE NOT EXISTS (SELECT FROM worktime.time_entry t WHERE t.company_id = p_company AND t.employee_id = p.id AND t.work_date = day.d)
    AND NOT EXISTS (SELECT FROM absence.leave_request r WHERE r.company_id = p_company AND r.employee_id = p.id
                      AND r.status IN ('pending','approved') AND day.d BETWEEN r.starts_on AND r.ends_on)
  GROUP BY p.membership_id
$$;

-- Prévient chacun de ce qui l'attend depuis p_days jours, au plus une fois tous les p_days jours. Le nouveau rappel remplace l'ancien.
CREATE FUNCTION platform.remind_reviewers(p_company uuid, p_days integer, p_zone text) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS
$$
DECLARE v_limit date := (now() AT TIME ZONE p_zone)::date - p_days; v_sent integer := 0; v_owners uuid[]; k record;
BEGIN
  -- Personne d'autre pour décider (petite équipe) : le propriétaire, même pour ce qu'il a saisi, puisqu'il en a le droit.
  v_owners := ARRAY(SELECT m.id FROM platform.membership m WHERE m.company_id = p_company AND m.status = 'active' AND iam.is_owner(m.id));
  FOR k IN
    WITH waiting AS (
      SELECT 'reminder.hours_to_review' AS kind, 'hours' AS group_key, 'attendance.approve' AS permission, t.employee_id, v.submitted_by_membership_id AS author, count(*)::integer AS n
      FROM worktime.time_entry t JOIN worktime.time_entry_version v ON v.time_entry_id = t.id AND v.version_no = t.current_version_no
      WHERE t.company_id = p_company AND t.status IN ('submitted','corrected') AND (t.updated_at AT TIME ZONE p_zone)::date <= v_limit
      GROUP BY t.employee_id, v.submitted_by_membership_id
      UNION ALL
      SELECT 'reminder.leave_to_review', 'leave', 'leave.review', r.employee_id, r.created_by_membership_id, count(*)::integer
      FROM absence.leave_request r
      WHERE r.company_id = p_company AND r.status = 'pending' AND (r.submitted_at AT TIME ZONE p_zone)::date <= v_limit
      GROUP BY r.employee_id, r.created_by_membership_id)
    SELECT w.kind, w.group_key, u.membership_id, sum(w.n)::integer AS n
    FROM waiting w
    CROSS JOIN LATERAL unnest(COALESCE(NULLIF(platform.reviewers_for(p_company, w.author, w.employee_id, w.permission), '{}'), v_owners)) AS u(membership_id)
    WHERE NOT EXISTS (SELECT FROM platform.notification o WHERE o.membership_id = u.membership_id AND o.kind = w.kind
                        AND (o.created_at AT TIME ZONE p_zone)::date > v_limit)
    GROUP BY w.kind, w.group_key, u.membership_id ORDER BY u.membership_id, w.kind
  LOOP
    UPDATE platform.notification SET read_at = now() WHERE membership_id = k.membership_id AND kind = k.kind AND read_at IS NULL;
    INSERT INTO platform.notification (company_id, membership_id, kind, group_key, occurrences)
    VALUES (p_company, k.membership_id, k.kind, k.group_key, k.n);
    v_sent := v_sent + 1;
  END LOOP;
  RETURN v_sent;
END $$;

-- Traite UNE entreprise dont l'heure est venue ; aucune ligne : plus rien à faire. Seulement les jours ouvrés, une fois par jour, et sans
-- doublon entre plusieurs instances. Une erreur annule les rappels de cette entreprise pour la journée, jamais ceux des autres.
CREATE FUNCTION platform.send_reminders() RETURNS TABLE (o_company uuid, o_sent integer, o_error text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS
$$
DECLARE s record; v_monday date; v_from date; v_to date; v_month date; v_rows integer;
BEGIN
  SELECT r.*, z.name AS zone, l.local::date AS today INTO s
  FROM platform.reminder_setting r
  JOIN platform.company c ON c.id = r.company_id AND c.status = 'active'
  CROSS JOIN LATERAL (SELECT app.safe_timezone(c.default_timezone) AS name) z
  CROSS JOIN LATERAL (SELECT now() AT TIME ZONE z.name AS local) l
  WHERE (r.hours <> 'off' OR r.review_after_days IS NOT NULL OR r.close_day IS NOT NULL)
    AND extract(hour FROM l.local) >= r.send_hour AND extract(hour FROM l.local) < 20
    AND (r.last_run_on IS NULL OR r.last_run_on < l.local::date)
    AND billing.has_active_access(c.id) AND absence.count_days(c.id, l.local::date, l.local::date, false, false) > 0
  ORDER BY r.last_run_on NULLS FIRST, r.company_id LIMIT 1 FOR UPDATE OF r SKIP LOCKED;
  IF NOT FOUND THEN RETURN; END IF;
  UPDATE platform.reminder_setting SET last_run_on = s.today WHERE company_id = s.company_id;
  o_company := s.company_id;
  o_sent := 0;

  BEGIN
    v_monday := date_trunc('week', s.today)::date;
    IF s.hours = 'daily' THEN
      SELECT max(g)::date INTO v_to FROM generate_series(s.today - 14, s.today - 1, interval '1 day') g
      WHERE absence.count_days(s.company_id, g::date, g::date, false, false) > 0; -- le jour ouvré précédent
      v_from := v_to;
    ELSIF s.hours = 'weekly' AND (s.hours_reminded_on IS NULL OR s.hours_reminded_on < v_monday) THEN
      v_from := v_monday - 7;
      v_to := v_monday - 1;
    END IF;
    IF v_to IS NOT NULL THEN
      INSERT INTO platform.notification (company_id, membership_id, kind, payload, occurrences)
      SELECT s.company_id, d.membership_id, 'reminder.hours_missing',
             CASE WHEN cardinality(d.days) = 1 THEN jsonb_build_object('date', d.days[1])
                  ELSE jsonb_build_object('start', d.days[1], 'end', d.days[cardinality(d.days)]) END, cardinality(d.days)
      FROM platform.days_without_hours(s.company_id, v_from, v_to) d;
      GET DIAGNOSTICS v_rows = ROW_COUNT;
      o_sent := o_sent + v_rows;
      UPDATE platform.reminder_setting SET hours_reminded_on = s.today WHERE company_id = s.company_id;
    END IF;

    IF s.review_after_days IS NOT NULL THEN
      o_sent := o_sent + platform.remind_reviewers(s.company_id, s.review_after_days, s.zone);
    END IF;

    -- Un seul rappel par mois ; un mois sans aucune heure n'a rien à clôturer.
    v_month := (date_trunc('month', s.today) - interval '1 month')::date;
    IF extract(day FROM s.today) >= s.close_day AND s.month_reminded IS DISTINCT FROM v_month
       AND EXISTS (SELECT FROM worktime.time_entry t WHERE t.company_id = s.company_id AND t.work_date >= v_month AND t.work_date < (v_month + interval '1 month')::date)
       AND NOT EXISTS (SELECT FROM worktime.time_period p WHERE p.company_id = s.company_id AND p.status = 'closed' AND p.period @> v_month) THEN
      INSERT INTO platform.notification (company_id, membership_id, kind, payload)
      SELECT s.company_id, m.id, 'reminder.month_to_close', jsonb_build_object('month', to_char(v_month, 'YYYY-MM'))
      FROM platform.membership m
      WHERE m.company_id = s.company_id AND m.status = 'active' AND iam.can_company(m.id, 'attendance.close_period');
      GET DIAGNOSTICS v_rows = ROW_COUNT;
      o_sent := o_sent + v_rows;
      UPDATE platform.reminder_setting SET month_reminded = v_month WHERE company_id = s.company_id;
    END IF;
  EXCEPTION WHEN OTHERS THEN
    o_sent := 0;
    o_error := SQLSTATE;
  END;
  RETURN NEXT;
END $$;

-- ------------------------------------------------------------------ rappels devenus sans objet
CREATE FUNCTION platform.settle_hours_reminder() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS
$$
BEGIN
  UPDATE platform.notification n SET read_at = now() FROM hr.employee e
  WHERE e.id = NEW.employee_id AND n.membership_id = e.membership_id AND n.kind = 'reminder.hours_missing' AND n.read_at IS NULL
    AND NEW.work_date BETWEEN COALESCE(n.payload->>'date', n.payload->>'start')::date AND COALESCE(n.payload->>'date', n.payload->>'end')::date;
  RETURN NULL;
END $$;
CREATE TRIGGER settle_hours_reminder AFTER INSERT ON worktime.time_entry FOR EACH ROW EXECUTE FUNCTION platform.settle_hours_reminder();

CREATE FUNCTION platform.settle_month_reminder() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS
$$
BEGIN
  UPDATE platform.notification SET read_at = now()
  WHERE company_id = NEW.company_id AND kind = 'reminder.month_to_close' AND read_at IS NULL AND payload->>'month' = to_char(lower(NEW.period), 'YYYY-MM');
  RETURN NULL;
END $$;
CREATE TRIGGER settle_month_reminder AFTER UPDATE OF status ON worktime.time_period
  FOR EACH ROW WHEN (NEW.status = 'closed') EXECUTE FUNCTION platform.settle_month_reminder();

REVOKE ALL ON FUNCTION platform.mute_notifications(text[]), platform.set_reminders(text, integer, integer, integer, uuid[]),
  platform.can_set_reminders(uuid), platform.reviewers_for(uuid, uuid, uuid, text), platform.days_without_hours(uuid, date, date),
  platform.remind_reviewers(uuid, integer, text), platform.send_reminders(), platform.settle_hours_reminder(), platform.settle_month_reminder() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION platform.mute_notifications(text[]), platform.set_reminders(text, integer, integer, integer, uuid[]),
  platform.can_set_reminders(uuid) TO jobly_app;
GRANT EXECUTE ON FUNCTION platform.send_reminders() TO jobly_scheduler;
