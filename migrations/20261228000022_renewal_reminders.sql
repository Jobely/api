-- Up Migration
-- Jobly — 022 Rappels d'échéance : 7 jours avant, 3 jours avant et la veille.
-- Aucun prestataire actuel ne prélève automatiquement : chaque période se paie à la main.

-- L'API valide les fuseaux avec sa propre liste : un nom inconnu de PostgreSQL ne doit rien bloquer.
CREATE FUNCTION app.safe_timezone(p_name text) RETURNS text
LANGUAGE plpgsql STABLE AS
$$
BEGIN
  PERFORM now() AT TIME ZONE p_name;
  RETURN COALESCE(p_name, 'UTC');
EXCEPTION WHEN invalid_parameter_value THEN RETURN 'UTC';
END $$;

-- Jours calendaires avant la fin de la période payée, dans le fuseau de l'entreprise (négatif pendant la
-- grâce). NULL : rien à renouveler (essai, accès expiré, résiliation demandée ou période suivante déjà payée).
-- Seule définition de l'échéance : l'e-mail et l'application disent la même chose.
CREATE FUNCTION billing.renewal_days_left(p_company uuid) RETURNS integer
LANGUAGE sql STABLE AS
$$
  SELECT (p.ends_at AT TIME ZONE z.tz)::date - (now() AT TIME ZONE z.tz)::date
  FROM billing.subscription s
  JOIN platform.company c ON c.id = s.company_id
  CROSS JOIN LATERAL (SELECT app.safe_timezone(c.default_timezone) AS tz) z
  JOIN LATERAL (SELECT pp.starts_at, pp.ends_at FROM billing.paid_period pp
    WHERE pp.company_id = s.company_id AND pp.superseded_at IS NULL ORDER BY pp.ends_at DESC LIMIT 1) p ON true
  WHERE s.company_id = p_company AND NOT s.cancel_at_period_end AND p.starts_at <= now()
    AND billing.subscription_state(s.company_id) IN ('active','grace')
$$;

-- Un rappel = une personne, une échéance, un palier. La contrainte UNIQUE interdit les doublons, même avec
-- plusieurs instances de l'API. Ni adresse ni contenu : uniquement ce qui prouve l'envoi.
CREATE TABLE billing.renewal_reminder (
  company_id      uuid NOT NULL REFERENCES platform.company(id),
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  paid_period_id  uuid NOT NULL REFERENCES billing.paid_period(id),
  days_before     smallint NOT NULL CHECK (days_before IN (7, 3, 1)),
  membership_id   uuid NOT NULL,
  attempts        smallint NOT NULL DEFAULT 1,
  next_attempt_at timestamptz NOT NULL,   -- réservation en cours, puis délai avant un nouvel essai
  sent_at         timestamptz,            -- accepté par le prestataire d'e-mail
  created_at      timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (company_id, membership_id) REFERENCES platform.membership(company_id, id),
  UNIQUE (paid_period_id, days_before, membership_id)
);
ALTER TABLE billing.renewal_reminder ENABLE ROW LEVEL SECURITY;
ALTER TABLE billing.renewal_reminder FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON billing.renewal_reminder
  USING (company_id = app.current_company()) WITH CHECK (company_id = app.current_company());

-- Réserve les rappels à envoyer maintenant et renvoie de quoi les écrire. Un palier manqué (panne) est
-- rattrapé tant que le suivant n'est pas atteint. Destinataires : membres actifs qui gèrent l'abonnement.
-- Non confirmé dans les 30 minutes : nouvel essai, 5 au plus.
CREATE FUNCTION billing.claim_renewal_reminders(p_limit integer)
RETURNS TABLE (o_id uuid, o_email text, o_first_name text, o_company_name text, o_plan_name text,
               o_ends_at timestamptz, o_grace_ends_at timestamptz, o_timezone text, o_days_left integer)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, billing AS
$$
  WITH due AS (
    SELECT p.company_id, p.id AS period_id, m.id AS membership_id, d.days_left,
           CASE WHEN d.days_left > 3 THEN 7 WHEN d.days_left > 1 THEN 3 ELSE 1 END AS stage
    FROM billing.paid_period p
    JOIN platform.company c ON c.id = p.company_id AND c.status = 'active'
    CROSS JOIN LATERAL (SELECT billing.renewal_days_left(p.company_id) AS days_left) d
    JOIN platform.membership m ON m.company_id = p.company_id AND m.status = 'active'
    JOIN platform.user_account u ON u.id = m.user_id AND u.status = 'active'
    WHERE p.superseded_at IS NULL AND p.starts_at <= now()
      AND p.ends_at > now() AND p.ends_at < now() + interval '9 days'
      AND d.days_left <= 7
      -- Heures de journée de l'entreprise : jamais un e-mail en pleine nuit.
      AND extract(hour FROM now() AT TIME ZONE app.safe_timezone(c.default_timezone)) BETWEEN 8 AND 19
      AND EXISTS (SELECT 1 FROM iam.effective_permissions(m.id) ep WHERE ep.permission_code = 'subscriptions.manage')
  ), todo AS (
    SELECT * FROM due
    WHERE NOT EXISTS (SELECT 1 FROM billing.renewal_reminder r
      WHERE r.paid_period_id = due.period_id AND r.days_before = due.stage AND r.membership_id = due.membership_id
        AND (r.sent_at IS NOT NULL OR r.next_attempt_at > now() OR r.attempts >= 5))
    ORDER BY period_id, membership_id LIMIT p_limit
  ), claimed AS (
    INSERT INTO billing.renewal_reminder AS r (company_id, paid_period_id, days_before, membership_id, next_attempt_at)
    SELECT company_id, period_id, stage, membership_id, now() + interval '30 minutes' FROM todo ORDER BY period_id, membership_id
    -- Condition relue après verrouillage : une autre instance a pu réserver la ligne entre-temps.
    ON CONFLICT (paid_period_id, days_before, membership_id) DO UPDATE
      SET attempts = r.attempts + 1, next_attempt_at = excluded.next_attempt_at
      WHERE r.sent_at IS NULL AND r.next_attempt_at <= now() AND r.attempts < 5
    RETURNING r.id, r.paid_period_id, r.membership_id
  )
  SELECT k.id, u.email::text, e.first_name, c.display_name, pl.name, p.ends_at, p.grace_ends_at,
         app.safe_timezone(c.default_timezone), t.days_left
  FROM claimed k
  JOIN todo t ON t.period_id = k.paid_period_id AND t.membership_id = k.membership_id
  JOIN billing.paid_period p ON p.id = k.paid_period_id
  JOIN billing.plan pl ON pl.id = p.plan_id
  JOIN platform.company c ON c.id = p.company_id
  JOIN platform.membership m ON m.id = k.membership_id
  JOIN platform.user_account u ON u.id = m.user_id
  LEFT JOIN hr.employee e ON e.company_id = m.company_id AND e.membership_id = m.id
$$;

CREATE FUNCTION billing.mark_reminder_sent(p_id uuid) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, billing AS
$$ UPDATE billing.renewal_reminder SET sent_at = now() WHERE id = p_id AND sent_at IS NULL $$;

-- Rôle des seules tâches automatiques, activé par SET LOCAL ROLE (jamais par héritage) : ces fonctions
-- parcourent toutes les entreprises et renvoient des adresses, une requête d'utilisateur ne peut pas les appeler.
DO $do$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'jobly_scheduler') THEN
    CREATE ROLE jobly_scheduler NOLOGIN NOSUPERUSER NOBYPASSRLS;
  END IF;
END $do$;
GRANT jobly_scheduler TO jobly_api WITH INHERIT FALSE, SET TRUE;
GRANT USAGE ON SCHEMA billing TO jobly_scheduler;

REVOKE ALL ON FUNCTION app.safe_timezone(text), billing.renewal_days_left(uuid),
  billing.claim_renewal_reminders(integer), billing.mark_reminder_sent(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.safe_timezone(text), billing.renewal_days_left(uuid) TO jobly_app;
GRANT EXECUTE ON FUNCTION billing.claim_renewal_reminders(integer), billing.mark_reminder_sent(uuid) TO jobly_scheduler;
