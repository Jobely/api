-- Up Migration
-- Jobly — 023 Rappels de fin d'essai et de retard de paiement, en plus des rappels d'échéance (022).
--   trial   : 3 jours avant la fin de l'essai et la veille (paliers 3 et 1)
--   renewal : 7 jours avant l'échéance, 3 jours avant et la veille (paliers 7, 3 et 1)
--   grace   : au début du délai de grâce et la veille du blocage (paliers 0 et 1)
DROP FUNCTION billing.claim_renewal_reminders(integer);
ALTER TABLE billing.renewal_reminder RENAME TO reminder;
ALTER TABLE billing.reminder RENAME COLUMN days_before TO stage;
ALTER TABLE billing.reminder
  DROP CONSTRAINT renewal_reminder_days_before_check,
  DROP CONSTRAINT renewal_reminder_paid_period_id_days_before_membership_id_key,
  ALTER COLUMN paid_period_id DROP NOT NULL,
  ADD COLUMN kind text NOT NULL DEFAULT 'renewal',
  ADD COLUMN trial_ends_at timestamptz,   -- l'essai n'a pas de période payée ; prolongé, il est rappelé de nouveau
  ADD CONSTRAINT reminder_stage_check CHECK (
       kind = 'trial'   AND stage IN (3, 1)    AND trial_ends_at IS NOT NULL AND paid_period_id IS NULL
    OR kind = 'renewal' AND stage IN (7, 3, 1) AND trial_ends_at IS NULL AND paid_period_id IS NOT NULL
    OR kind = 'grace'   AND stage IN (0, 1)    AND trial_ends_at IS NULL AND paid_period_id IS NOT NULL),
  ADD CONSTRAINT reminder_once UNIQUE NULLS NOT DISTINCT (company_id, kind, paid_period_id, trial_ends_at, stage, membership_id);
ALTER TABLE billing.reminder ALTER COLUMN kind DROP DEFAULT;

-- Réserve les rappels à envoyer maintenant et renvoie de quoi les écrire. Un palier manqué (panne) est
-- rattrapé tant que le suivant n'est pas atteint. Destinataires : membres actifs qui gèrent l'abonnement.
-- Non confirmé dans les 30 minutes : nouvel essai, 5 au plus.
CREATE FUNCTION billing.claim_reminders(p_limit integer)
RETURNS TABLE (o_id uuid, o_kind text, o_email text, o_first_name text, o_company_name text, o_plan_name text,
               o_ends_at timestamptz, o_grace_ends_at timestamptz, o_timezone text, o_days_left integer)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, billing AS
$$
  WITH candidate AS (
    SELECT s.company_id, z.tz, x.kind,
           CASE WHEN x.kind <> 'trial' THEN p.id END AS period_id,
           CASE WHEN x.kind = 'trial' THEN s.trial_ends_at END AS trial_ends_at,
           -- Jours restants avant la fin de l'essai, l'échéance ou le blocage.
           CASE x.kind WHEN 'trial'   THEN (s.trial_ends_at AT TIME ZONE z.tz)::date - (now() AT TIME ZONE z.tz)::date
                       WHEN 'renewal' THEN billing.renewal_days_left(s.company_id)
                       WHEN 'grace'   THEN (p.grace_ends_at AT TIME ZONE z.tz)::date - (now() AT TIME ZONE z.tz)::date END AS days_left
    FROM billing.subscription s
    JOIN platform.company c ON c.id = s.company_id AND c.status = 'active'
    CROSS JOIN LATERAL (SELECT app.safe_timezone(c.default_timezone) AS tz) z
    LEFT JOIN LATERAL (SELECT pp.id, pp.ends_at, pp.grace_ends_at FROM billing.paid_period pp
      WHERE pp.company_id = s.company_id AND pp.superseded_at IS NULL ORDER BY pp.ends_at DESC LIMIT 1) p ON true
    -- subscription_state écarte déjà les entreprises résiliées, suspendues ou bloquées.
    CROSS JOIN LATERAL (SELECT CASE billing.subscription_state(s.company_id)
      WHEN 'trialing' THEN 'trial' WHEN 'active' THEN 'renewal' WHEN 'grace' THEN 'grace' END AS kind) x
    WHERE (s.trial_ends_at BETWEEN now() AND now() + interval '5 days' OR p.ends_at < now() + interval '9 days' AND p.grace_ends_at > now())
      -- Heures de journée de l'entreprise : jamais un e-mail en pleine nuit.
      AND extract(hour FROM now() AT TIME ZONE z.tz) BETWEEN 8 AND 19
  ), due AS (
    SELECT k.*, m.id AS membership_id,
           CASE k.kind WHEN 'grace' THEN CASE WHEN k.days_left > 1 THEN 0 ELSE 1 END
                       ELSE CASE WHEN k.days_left > 3 THEN 7 WHEN k.days_left > 1 THEN 3 ELSE 1 END END AS stage
    FROM candidate k
    JOIN platform.membership m ON m.company_id = k.company_id AND m.status = 'active'
    JOIN platform.user_account u ON u.id = m.user_id AND u.status = 'active'
    WHERE (k.kind = 'trial' AND k.days_left <= 3 OR k.kind = 'renewal' AND k.days_left <= 7 OR k.kind = 'grace')
      AND EXISTS (SELECT 1 FROM iam.effective_permissions(m.id) ep WHERE ep.permission_code = 'subscriptions.manage')
  ), todo AS (
    SELECT * FROM due
    WHERE NOT EXISTS (SELECT 1 FROM billing.reminder r
      WHERE r.company_id = due.company_id AND r.kind = due.kind AND r.stage = due.stage AND r.membership_id = due.membership_id
        AND r.paid_period_id IS NOT DISTINCT FROM due.period_id AND r.trial_ends_at IS NOT DISTINCT FROM due.trial_ends_at
        AND (r.sent_at IS NOT NULL OR r.next_attempt_at > now() OR r.attempts >= 5))
    ORDER BY company_id, membership_id LIMIT p_limit
  ), claimed AS (
    INSERT INTO billing.reminder AS r (company_id, kind, paid_period_id, trial_ends_at, stage, membership_id, next_attempt_at)
    SELECT company_id, kind, period_id, trial_ends_at, stage, membership_id, now() + interval '30 minutes' FROM todo ORDER BY company_id, membership_id
    -- Condition relue après verrouillage : une autre instance a pu réserver la ligne entre-temps.
    ON CONFLICT ON CONSTRAINT reminder_once DO UPDATE
      SET attempts = r.attempts + 1, next_attempt_at = excluded.next_attempt_at
      WHERE r.sent_at IS NULL AND r.next_attempt_at <= now() AND r.attempts < 5
    RETURNING r.id, r.membership_id
  )
  SELECT k.id, t.kind, u.email::text, e.first_name, c.display_name, pl.name,
         COALESCE(p.ends_at, t.trial_ends_at), p.grace_ends_at, t.tz, t.days_left
  FROM claimed k
  JOIN todo t ON t.membership_id = k.membership_id
  JOIN platform.company c ON c.id = t.company_id
  JOIN platform.membership m ON m.id = k.membership_id
  JOIN platform.user_account u ON u.id = m.user_id
  LEFT JOIN billing.paid_period p ON p.id = t.period_id
  LEFT JOIN billing.plan pl ON pl.id = p.plan_id
  LEFT JOIN hr.employee e ON e.company_id = m.company_id AND e.membership_id = m.id
$$;

CREATE OR REPLACE FUNCTION billing.mark_reminder_sent(p_id uuid) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, billing AS
$$ UPDATE billing.reminder SET sent_at = now() WHERE id = p_id AND sent_at IS NULL $$;

REVOKE ALL ON FUNCTION billing.claim_reminders(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION billing.claim_reminders(integer) TO jobly_scheduler;
