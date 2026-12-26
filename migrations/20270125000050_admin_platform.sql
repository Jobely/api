-- Up Migration
-- Jobly — 050 Back-office : entreprises, tableau de bord, rôles de l'équipe.
--
-- L'équipe lit l'abonnement des entreprises par ces fonctions et par rien d'autre. Elles ne rendent ni employé, ni compte, ni adresse
-- e-mail, ni effectif : les données RH restent hors d'atteinte du rôle jobly_platform_admin.
-- Mois en temps universel, qui est l'heure du Togo.

-- ------------------------------------------------------------------ inscriptions et suppressions
-- Une entreprise effacée sans avoir payé ne laisse aucune ligne : sans ce relevé, les inscriptions passées diminueraient.
-- Une date et un genre, sans identifiant : on ne peut pas remonter à l'entreprise.
CREATE TABLE platform.growth_event (
  id   bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('signup','deletion')),
  at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON platform.growth_event (at);
REVOKE ALL ON platform.growth_event FROM PUBLIC, jobly_app;
INSERT INTO platform.growth_event (kind, at) SELECT 'signup', created_at FROM platform.company ORDER BY created_at;
INSERT INTO platform.growth_event (kind, at) SELECT 'deletion', closed_at FROM platform.company WHERE status = 'closed' AND closed_at IS NOT NULL;

CREATE FUNCTION platform.note_growth() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  INSERT INTO platform.growth_event (kind) VALUES (CASE WHEN TG_OP = 'INSERT' THEN 'signup' ELSE 'deletion' END);
  RETURN NULL;
END $$;
CREATE TRIGGER growth_signup AFTER INSERT ON platform.company FOR EACH ROW EXECUTE FUNCTION platform.note_growth();
CREATE TRIGGER growth_closed AFTER UPDATE OF status ON platform.company FOR EACH ROW
  WHEN (NEW.status = 'closed' AND OLD.status <> 'closed') EXECUTE FUNCTION platform.note_growth();
CREATE TRIGGER growth_deleted AFTER DELETE ON platform.company FOR EACH ROW
  WHEN (OLD.status <> 'closed') EXECUTE FUNCTION platform.note_growth();

-- ------------------------------------------------------------------ entreprises
/* Une ligne par entreprise. « closed » : supprimée, seuls son nom et ses factures sont gardés. */
CREATE FUNCTION billing.admin_subscriptions()
RETURNS TABLE (company_id uuid, name text, legal_name text, country text, created_at timestamptz, state text, plan text, billing_interval text,
               trial_ends_at timestamptz, paid_until timestamptz, grace_ends_at timestamptz, cancels boolean, deletion_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT c.id, c.display_name, c.legal_name, c.country_code::text, c.created_at,
         CASE WHEN c.status = 'closed' THEN 'closed' ELSE billing.subscription_state(c.id) END,
         p.name, last.billing_interval, s.trial_ends_at, last.ends_at, last.grace_ends_at, s.cancel_at_period_end, CASE WHEN c.status <> 'closed' THEN c.deletion_at END
  FROM platform.company c
  JOIN billing.subscription s ON s.company_id = c.id
  LEFT JOIN billing.plan p ON p.id = billing.current_plan(c.id)
  LEFT JOIN LATERAL (SELECT x.billing_interval, x.ends_at, x.grace_ends_at FROM billing.paid_period x
    WHERE x.company_id = c.id AND x.superseded_at IS NULL ORDER BY x.ends_at DESC LIMIT 1) last ON true
$$;

/* Les plus récentes d'abord. p_after : dernière entreprise de la page précédente. p_state : état, ou « deletion » pour une suppression prévue. */
CREATE FUNCTION billing.admin_companies(p_search text, p_state text, p_after uuid, p_limit integer)
RETURNS TABLE (id uuid, name text, "legalName" text, country text, "createdAt" timestamptz, state text, plan text, "interval" text,
               "trialEndsAt" timestamptz, "paidUntil" timestamptz, "graceEndsAt" timestamptz, "cancelAtPeriodEnd" boolean, "deletionAt" timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT a.* FROM billing.admin_subscriptions() a
  WHERE (p_search IS NULL OR strpos(lower(a.name), lower(p_search)) > 0 OR strpos(lower(a.legal_name), lower(p_search)) > 0)
    AND (p_state IS NULL OR CASE p_state WHEN 'deletion' THEN a.deletion_at IS NOT NULL ELSE a.state = p_state END)
    AND (p_after IS NULL OR (a.created_at, a.company_id) < (SELECT c.created_at, c.id FROM platform.company c WHERE c.id = p_after))
  ORDER BY a.created_at DESC, a.company_id DESC LIMIT p_limit
$$;

/* Une entreprise, avec ce que la liste ne montre pas. Aucune ligne si elle n'existe pas. */
CREATE FUNCTION billing.admin_company(p_company uuid)
RETURNS TABLE (id uuid, name text, "legalName" text, country text, "createdAt" timestamptz, state text, plan text, "interval" text,
               "trialEndsAt" timestamptz, "paidUntil" timestamptz, "graceEndsAt" timestamptz, "cancelAtPeriodEnd" boolean, "deletionAt" timestamptz,
               region text, "nextPlan" text, "nextInterval" text, "canceledAt" timestamptz, "deletionRequestedAt" timestamptz, "closedAt" timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT a.*, r.name, n.name, s.scheduled_interval, s.canceled_at, CASE WHEN c.status <> 'closed' THEN c.deletion_requested_at END, c.closed_at
  FROM billing.admin_subscriptions() a
  JOIN platform.company c ON c.id = a.company_id
  JOIN billing.subscription s ON s.company_id = a.company_id
  LEFT JOIN billing.price_region r ON r.id = billing.company_region(a.company_id)
  LEFT JOIN billing.plan n ON n.id = s.scheduled_plan_id
  WHERE a.company_id = p_company
$$;

/* Factures, les plus récentes d'abord. « expired » : demande de paiement dont les 24 heures sont passées. */
CREATE FUNCTION billing.admin_invoices(p_company uuid)
RETURNS TABLE (id uuid, number text, status text, kind text, plan text, "interval" text, minor text, digits integer, currency text,
               "createdAt" timestamptz, "paidAt" timestamptz, "periodStart" timestamptz, "periodEnd" timestamptz, "lastPayment" text, "toReview" boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT i.id, i.invoice_number, CASE WHEN i.status = 'open' AND i.expires_at <= now() THEN 'expired' ELSE i.status END, i.kind, i.plan_name, i.billing_interval,
         i.total_minor::text, cur.minor_digits::integer, i.currency::text, i.created_at, i.paid_at, i.period_start, i.period_end,
         (SELECT a.status FROM billing.payment_attempt a WHERE a.invoice_id = i.id ORDER BY a.created_at DESC LIMIT 1),
         EXISTS (SELECT 1 FROM billing.payment_attempt a WHERE a.invoice_id = i.id AND a.needs_review)
  FROM billing.invoice i JOIN billing.currency cur ON cur.code = i.currency
  WHERE i.company_id = p_company ORDER BY i.created_at DESC, i.id LIMIT 100
$$;

/* Historique de l'abonnement, le plus récent d'abord. `payload` n'est pas rendu. */
CREATE FUNCTION billing.admin_events(p_company uuid)
RETURNS TABLE (id uuid, type text, "fromPlan" text, "toPlan" text, at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT e.id, e.event_type, f.name, t.name, e.created_at
  FROM billing.subscription_event e LEFT JOIN billing.plan f ON f.id = e.from_plan_id LEFT JOIN billing.plan t ON t.id = e.to_plan_id
  WHERE e.company_id = p_company ORDER BY e.created_at DESC, e.id LIMIT 50
$$;

-- ------------------------------------------------------------------ tableau de bord
/**
 * Par mois, du plus ancien au plus récent. « customers » : premier paiement d'une entreprise. « departures » : accès payé terminé, délai de grâce
 * compris, et jamais repris depuis ; une entreprise qui revient n'est donc plus comptée comme partie.
 */
CREATE FUNCTION billing.admin_growth(p_months integer)
RETURNS TABLE (month text, signups integer, customers integer, departures integer, deletions integer)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  WITH m AS (
    SELECT to_char(x, 'YYYY-MM') AS month
    FROM generate_series(date_trunc('month', now() AT TIME ZONE 'UTC') - make_interval(months => p_months - 1), date_trunc('month', now() AT TIME ZONE 'UTC'), interval '1 month') x
  ), fact AS (
    SELECT kind, at FROM platform.growth_event
    UNION ALL
    SELECT 'customer', min(p.created_at) FROM billing.paid_period p GROUP BY p.company_id
    UNION ALL
    SELECT 'departure', least(d.at, d.closed_at) FROM (
      SELECT DISTINCT ON (p.company_id) c.closed_at, CASE WHEN s.cancel_at_period_end THEN p.ends_at ELSE p.grace_ends_at END AS at
      FROM billing.paid_period p JOIN billing.subscription s ON s.company_id = p.company_id JOIN platform.company c ON c.id = p.company_id
      WHERE p.superseded_at IS NULL ORDER BY p.company_id, p.ends_at DESC) d
    WHERE least(d.at, d.closed_at) <= now()
  ), n AS (SELECT to_char(at AT TIME ZONE 'UTC', 'YYYY-MM') AS month, kind, count(*)::integer AS n FROM fact GROUP BY 1, 2)
  SELECT m.month, COALESCE(sum(n.n) FILTER (WHERE n.kind = 'signup'), 0)::integer, COALESCE(sum(n.n) FILTER (WHERE n.kind = 'customer'), 0)::integer,
         COALESCE(sum(n.n) FILTER (WHERE n.kind = 'departure'), 0)::integer, COALESCE(sum(n.n) FILTER (WHERE n.kind = 'deletion'), 0)::integer
  FROM m LEFT JOIN n USING (month) GROUP BY m.month ORDER BY m.month
$$;

/* Factures réglées par mois et par devise. Deux devises ne s'additionnent jamais. Un mois sans paiement n'a pas de ligne. */
CREATE FUNCTION billing.admin_revenue(p_months integer)
RETURNS TABLE (month text, currency text, digits integer, minor text, payments integer)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT to_char(i.paid_at AT TIME ZONE 'UTC', 'YYYY-MM'), i.currency::text, cur.minor_digits::integer, sum(i.total_minor)::text, count(*)::integer
  FROM billing.invoice i JOIN billing.currency cur ON cur.code = i.currency
  WHERE i.status = 'paid' AND i.total_minor > 0
    AND i.paid_at >= (date_trunc('month', now() AT TIME ZONE 'UTC') - make_interval(months => p_months - 1)) AT TIME ZONE 'UTC'
  GROUP BY 1, 2, 3 ORDER BY 1, 2
$$;

/* Situation présente. Essais : ceux qui se terminent sous 7 jours sans paiement, puis ceux des 90 derniers jours et combien ont payé. */
CREATE FUNCTION billing.admin_situation()
RETURNS TABLE (states jsonb, "trialsEnding" integer, "trialsEnded" integer, "trialsConverted" integer, cancellations integer, deletions integer, "paymentsToReview" integer)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  WITH a AS MATERIALIZED (SELECT * FROM billing.admin_subscriptions())
  SELECT (SELECT COALESCE(jsonb_object_agg(x.state, x.n), '{}') FROM (SELECT a.state, count(*) AS n FROM a WHERE a.state IS NOT NULL GROUP BY a.state) x),
         count(*) FILTER (WHERE a.state = 'trialing' AND a.trial_ends_at <= now() + interval '7 days')::integer,
         count(*) FILTER (WHERE a.trial_ends_at BETWEEN now() - interval '90 days' AND now())::integer,
         count(*) FILTER (WHERE a.trial_ends_at BETWEEN now() - interval '90 days' AND now() AND a.paid_until IS NOT NULL)::integer,
         count(*) FILTER (WHERE a.state = 'active' AND a.cancels)::integer,
         count(*) FILTER (WHERE a.deletion_at IS NOT NULL)::integer,
         (SELECT count(*)::integer FROM billing.payment_attempt p WHERE p.needs_review)
  FROM a
$$;

-- ------------------------------------------------------------------ rôles de l'équipe
-- owner : tout, dont l'équipe ; manager : catalogue, paiements, assistance, journal ; support : assistance ; viewer : lecture.
-- Ce que chaque rôle permet est écrit dans src/admin/admin-rights.ts. Les comptes déjà créés gardent tous leurs droits.
ALTER TABLE platform.admin_account ADD COLUMN role text NOT NULL DEFAULT 'owner' CHECK (role IN ('owner','manager','support','viewer'));
ALTER TABLE platform.admin_account ALTER COLUMN role DROP DEFAULT;

/**
 * Change le rôle ou l'état d'un membre de l'équipe ; NULL = inchangé. Seul chemin : jobly_platform_admin ne peut pas écrire ces colonnes.
 * Nul ne change son propre compte : il reste donc toujours au moins une personne « owner » active, celle qui agit.
 * Le verrou empêche deux « owner » de se retirer leurs droits l'un à l'autre au même instant.
 */
CREATE FUNCTION platform.admin_update_member(p_actor uuid, p_member uuid, p_role text, p_status text) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('platform.admin_team', 0));
  IF NOT EXISTS (SELECT 1 FROM platform.admin_account a WHERE a.id = p_actor AND a.role = 'owner' AND a.status = 'active') THEN RETURN 'not_allowed'; END IF;
  IF p_actor = p_member THEN RETURN 'own_account'; END IF;
  UPDATE platform.admin_account a SET role = COALESCE(p_role, a.role), status = COALESCE(p_status, a.status) WHERE a.id = p_member;
  IF NOT FOUND THEN RETURN 'not_found'; END IF;
  IF p_status = 'disabled' THEN
    UPDATE platform.admin_session x SET revoked_at = now() WHERE x.admin_id = p_member AND x.revoked_at IS NULL;
  END IF;
  RETURN 'done';
END $$;

REVOKE ALL ON FUNCTION platform.note_growth(), billing.admin_subscriptions(), billing.admin_companies(text, text, uuid, integer), billing.admin_company(uuid),
  billing.admin_invoices(uuid), billing.admin_events(uuid), billing.admin_growth(integer), billing.admin_revenue(integer), billing.admin_situation(),
  platform.admin_update_member(uuid, uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION billing.admin_companies(text, text, uuid, integer), billing.admin_company(uuid), billing.admin_invoices(uuid), billing.admin_events(uuid),
  billing.admin_growth(integer), billing.admin_revenue(integer), billing.admin_situation(), platform.admin_update_member(uuid, uuid, text, text) TO jobly_platform_admin;
