-- Up Migration
-- Jobly — 018 Abonnement : accès lié à la date payée, changements de formule, factures.
--
-- billing.paid_period est la SEULE source de vérité de ce qui est payé. L'état de
-- l'abonnement et la formule en vigueur s'en déduisent par la date : aucune tâche planifiée
-- n'est nécessaire pour qu'un accès expire ou qu'un changement prévu prenne effet.
-- L'API n'écrit aucune table d'abonnement : elle passe par request_change et set_cancellation.
-- Seule settle_invoice ouvre une période payée ; aucun rôle ne peut encore l'appeler
-- (elle le sera par le module de paiement, après vérification auprès du prestataire).

ALTER TABLE billing.subscription
  ADD COLUMN region_id uuid REFERENCES billing.price_region(id),   -- figée au premier règlement
  ADD COLUMN scheduled_plan_id uuid REFERENCES billing.plan(id),
  ADD COLUMN scheduled_interval text CHECK (scheduled_interval IN ('month','year')),
  ADD CONSTRAINT subscription_scheduled_check CHECK ((scheduled_plan_id IS NULL) = (scheduled_interval IS NULL));
COMMENT ON COLUMN billing.subscription.plan_id IS 'Formule de l''essai. Formule en vigueur : billing.current_plan().';
COMMENT ON COLUMN billing.subscription.current_period_end IS 'Non utilisé après l''essai : voir billing.paid_period.';
COMMENT ON COLUMN billing.subscription.status IS 'État administratif. État réel, selon la date : billing.subscription_state().';

-- Une facture est figée dès sa création (prix, acheteur, formule). Elle reçoit son numéro
-- au règlement : une demande de paiement abandonnée ne crée pas de trou dans la numérotation.
ALTER TABLE billing.invoice
  ADD COLUMN kind text NOT NULL CHECK (kind IN ('start','renewal','upgrade')),
  ADD COLUMN plan_id uuid NOT NULL REFERENCES billing.plan(id),
  ADD COLUMN billing_interval text NOT NULL CHECK (billing_interval IN ('month','year')),
  ADD COLUMN region_id uuid NOT NULL,
  ADD COLUMN price_minor bigint NOT NULL CHECK (price_minor >= 0),
  ADD COLUMN credit_minor bigint NOT NULL DEFAULT 0 CHECK (credit_minor >= 0),
  ADD COLUMN plan_name text NOT NULL,
  ADD COLUMN buyer_name text NOT NULL,
  ADD COLUMN buyer_country char(2) NOT NULL,
  ADD COLUMN expires_at timestamptz NOT NULL,
  ADD CONSTRAINT invoice_region_currency_fkey FOREIGN KEY (region_id, currency) REFERENCES billing.price_region(id, currency),
  ADD CONSTRAINT invoice_subtotal_check CHECK (subtotal_minor = greatest(price_minor - credit_minor, 0)),
  ADD CONSTRAINT invoice_paid_check CHECK (status <> 'paid' OR (invoice_number IS NOT NULL AND paid_at IS NOT NULL));
CREATE UNIQUE INDEX invoice_one_open ON billing.invoice (company_id) WHERE status = 'open';
CREATE INDEX invoice_company_created ON billing.invoice (company_id, created_at DESC);

CREATE TABLE billing.invoice_counter (year integer PRIMARY KEY, last_number integer NOT NULL);

CREATE TABLE billing.paid_period (
  company_id       uuid NOT NULL REFERENCES platform.company(id),
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  invoice_id       uuid NOT NULL UNIQUE,
  plan_id          uuid NOT NULL REFERENCES billing.plan(id),
  billing_interval text NOT NULL CHECK (billing_interval IN ('month','year')),
  value_minor      bigint NOT NULL CHECK (value_minor >= 0), -- base du temps restant à déduire
  starts_at        timestamptz NOT NULL,
  ends_at          timestamptz NOT NULL,
  grace_ends_at    timestamptz NOT NULL,
  anchor_day       smallint NOT NULL CHECK (anchor_day BETWEEN 1 AND 31), -- 31 janv. → 28 févr. → 31 mars
  superseded_at    timestamptz,                              -- remplacée par un passage supérieur
  created_at       timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (company_id, invoice_id) REFERENCES billing.invoice(company_id, id),
  CHECK (ends_at > starts_at), CHECK (grace_ends_at >= ends_at),
  CONSTRAINT paid_period_no_overlap EXCLUDE USING gist
    (company_id WITH =, tstzrange(starts_at, ends_at) WITH &&) WHERE (superseded_at IS NULL)
);
CREATE INDEX paid_period_company_end ON billing.paid_period (company_id, ends_at DESC) WHERE superseded_at IS NULL;
ALTER TABLE billing.paid_period ENABLE ROW LEVEL SECURITY;
ALTER TABLE billing.paid_period FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON billing.paid_period
  USING (company_id = app.current_company()) WITH CHECK (company_id = app.current_company());

-- ---------------------------------------------------------------------
-- Lecture (SECURITY INVOKER : sous la RLS, chacun ne voit que son entreprise)
-- ---------------------------------------------------------------------
-- trialing, active, grace (accès ouvert) ; expired, restricted, suspended, canceled (bloqué).
CREATE FUNCTION billing.subscription_state(p_company uuid) RETURNS text
LANGUAGE sql STABLE AS
$$
  SELECT CASE
    WHEN s.status IN ('restricted','suspended','canceled','expired') THEN s.status
    WHEN s.status = 'trialing' THEN CASE WHEN s.trial_ends_at > now() THEN 'trialing' ELSE 'expired' END
    WHEN p.ends_at > now() THEN 'active'
    -- Une résiliation prend fin à la date payée, sans délai de grâce.
    WHEN p.grace_ends_at > now() AND NOT s.cancel_at_period_end THEN 'grace'
    ELSE 'expired' END
  FROM billing.subscription s
  LEFT JOIN LATERAL (SELECT pp.ends_at, pp.grace_ends_at FROM billing.paid_period pp
    WHERE pp.company_id = s.company_id AND pp.superseded_at IS NULL ORDER BY pp.ends_at DESC LIMIT 1) p ON true
  WHERE s.company_id = p_company
$$;

CREATE OR REPLACE FUNCTION billing.has_active_access(p_company uuid) RETURNS boolean
LANGUAGE sql STABLE AS
$$ SELECT COALESCE(billing.subscription_state(p_company) IN ('trialing','active','grace'), false) $$;

-- Formule en vigueur : dernière période payée déjà commencée, sinon formule de l'essai.
CREATE FUNCTION billing.current_plan(p_company uuid) RETURNS uuid
LANGUAGE sql STABLE AS
$$
  SELECT COALESCE(
    (SELECT pp.plan_id FROM billing.paid_period pp
      WHERE pp.company_id = p_company AND pp.superseded_at IS NULL AND pp.starts_at <= now()
      ORDER BY pp.ends_at DESC LIMIT 1),
    (SELECT s.plan_id FROM billing.subscription s WHERE s.company_id = p_company))
$$;

CREATE OR REPLACE FUNCTION billing.entitlement(p_company uuid, p_key text) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, billing AS
$$
  SELECT COALESCE(
    (SELECT o.value FROM billing.entitlement_override o
      WHERE o.company_id = p_company AND o.key = p_key
        AND (o.expires_at IS NULL OR o.expires_at > now())
      ORDER BY o.created_at DESC LIMIT 1),
    (SELECT pe.value FROM billing.plan_entitlement pe
      WHERE pe.plan_id = billing.current_plan(p_company) AND pe.key = p_key),
    (SELECT d.default_value FROM billing.entitlement_definition d WHERE d.key = p_key)
  )
$$;

-- Région figée au premier règlement ; avant, celle du pays, ou la région par défaut si le pays
-- n'est dans aucune région. NULL = abonnement indisponible (dont région désactivée).
CREATE FUNCTION billing.company_region(p_company uuid) RETURNS uuid
LANGUAGE sql STABLE AS
$$
  SELECT COALESCE(s.region_id, (
    SELECT r.id FROM billing.price_region r
    WHERE r.is_active AND r.id = COALESCE(
      (SELECT rc.region_id FROM billing.price_region_country rc WHERE rc.country_code = c.country_code),
      (SELECT st.default_region_id FROM billing.settings st))))
  FROM platform.company c JOIN billing.subscription s ON s.company_id = c.id WHERE c.id = p_company
$$;

-- ---------------------------------------------------------------------
-- Calculs
-- ---------------------------------------------------------------------
-- Ajoute un mois ou un an en gardant le jour d'origine quand le mois le permet.
CREATE FUNCTION billing.add_interval(p_from timestamptz, p_interval text, p_anchor integer) RETURNS timestamptz
LANGUAGE sql IMMUTABLE AS
$$
  SELECT (date_trunc('month', t) + (t - date_trunc('day', t)) + make_interval(days => least(p_anchor,
           extract(day FROM date_trunc('month', t) + interval '1 month' - interval '1 day')::integer) - 1)) AT TIME ZONE 'UTC'
  FROM (SELECT (p_from AT TIME ZONE 'UTC') + CASE p_interval WHEN 'year' THEN interval '1 year' ELSE interval '1 month' END AS t) x
$$;

-- Dates de la période qu'ouvrirait un règlement effectué maintenant.
CREATE FUNCTION billing.next_period(
  p_company uuid, p_kind text, p_interval text, p_price bigint, p_credit bigint,
  OUT starts_at timestamptz, OUT ends_at timestamptz, OUT anchor_day integer)
LANGUAGE plpgsql STABLE AS
$$
DECLARE v_last billing.paid_period%ROWTYPE; v_from timestamptz := now(); v_trial timestamptz;
BEGIN
  SELECT * INTO v_last FROM billing.paid_period p
   WHERE p.company_id = p_company AND p.superseded_at IS NULL ORDER BY p.ends_at DESC LIMIT 1;
  starts_at := now();
  anchor_day := extract(day FROM now() AT TIME ZONE 'UTC');

  IF p_kind <> 'upgrade' THEN
    IF v_last.id IS NOT NULL AND billing.subscription_state(p_company) IN ('active','grace') THEN
      -- Continuité : les jours de grâce utilisés font partie de la période payée.
      IF billing.add_interval(v_last.ends_at, p_interval, v_last.anchor_day) > now() THEN
        starts_at := v_last.ends_at; v_from := v_last.ends_at; anchor_day := v_last.anchor_day;
      END IF;
    ELSIF v_last.id IS NULL THEN
      -- Souscription pendant l'essai : effet immédiat, les jours d'essai restants s'ajoutent.
      SELECT s.trial_ends_at INTO v_trial FROM billing.subscription s
       WHERE s.company_id = p_company AND s.status = 'trialing' AND s.trial_ends_at > now();
      IF v_trial IS NOT NULL THEN
        v_from := v_trial; anchor_day := extract(day FROM v_trial AT TIME ZONE 'UTC');
      END IF;
    END IF;
  END IF;

  ends_at := billing.add_interval(v_from, p_interval, anchor_day);
  IF p_credit > p_price AND p_price > 0 THEN
    -- Le temps restant vaut plus que le nouveau prix : la durée est allongée, rien n'est perdu.
    ends_at := v_from + (ends_at - v_from) * (p_credit::double precision / p_price);
    anchor_day := extract(day FROM ends_at AT TIME ZONE 'UTC');
  END IF;
END $$;

CREATE TYPE billing.change_quote AS (
  kind text, plan_id uuid, billing_interval text, region_id uuid, currency text, minor_digits integer,
  price_minor bigint, credit_minor bigint, total_minor bigint, starts_at timestamptz, ends_at timestamptz);

-- Devis d'un changement (p_plan, p_interval) ou d'un renouvellement (p_plan NULL). N'écrit rien.
--   start    : aucune période en cours (essai, grâce, accès expiré)
--   renewal  : période suivante, à la suite de la période en cours
--   upgrade  : effet immédiat, temps restant déduit
--   schedule : passage inférieur, appliqué au prochain renouvellement, rien à payer maintenant
--   keep     : annule un passage inférieur prévu
-- Refus métier : SQLSTATE JB030, le message est un code stable traduit par l'API.
CREATE FUNCTION billing.quote_change(p_company uuid, p_plan uuid, p_interval text) RETURNS billing.change_quote
LANGUAGE plpgsql STABLE AS
$$
DECLARE
  s billing.subscription%ROWTYPE; cur billing.paid_period%ROWTYPE; last billing.paid_period%ROWTYPE;
  q billing.change_quote; v_state text := billing.subscription_state(p_company);
  v_plan billing.plan%ROWTYPE; v_cur_price bigint; v_last_price bigint;
BEGIN
  SELECT * INTO s FROM billing.subscription x WHERE x.company_id = p_company;
  IF s.id IS NULL THEN RAISE EXCEPTION 'no_active_subscription' USING ERRCODE = 'JB030'; END IF;
  IF s.status = 'suspended' THEN RAISE EXCEPTION 'subscription_suspended' USING ERRCODE = 'JB030'; END IF;
  SELECT * INTO cur FROM billing.paid_period p WHERE p.company_id = p_company AND p.superseded_at IS NULL
     AND p.starts_at <= now() AND p.ends_at > now();
  SELECT * INTO last FROM billing.paid_period p WHERE p.company_id = p_company AND p.superseded_at IS NULL
   ORDER BY p.ends_at DESC LIMIT 1;

  IF p_plan IS NULL THEN
    IF last.id IS NULL THEN RAISE EXCEPTION 'no_active_subscription' USING ERRCODE = 'JB030'; END IF;
    IF last.starts_at > now() THEN RAISE EXCEPTION 'already_renewed' USING ERRCODE = 'JB030'; END IF;
    q.kind := 'renewal';
    q.plan_id := COALESCE(s.scheduled_plan_id, last.plan_id);
    q.billing_interval := COALESCE(s.scheduled_interval, last.billing_interval);
  ELSE
    q.plan_id := p_plan; q.billing_interval := p_interval;
  END IF;

  -- Une formule retirée de la vente reste ouverte à ceux qui l'utilisent encore.
  SELECT * INTO v_plan FROM billing.plan x WHERE x.id = q.plan_id;
  IF v_plan.id IS NULL OR NOT (v_plan.is_active AND v_plan.is_public)
     AND NOT COALESCE(v_state IN ('active','grace') AND q.plan_id IN (last.plan_id, cur.plan_id, s.scheduled_plan_id), false) THEN
    RAISE EXCEPTION 'plan_unavailable' USING ERRCODE = 'JB030';
  END IF;

  q.region_id := billing.company_region(p_company);
  IF q.region_id IS NULL THEN RAISE EXCEPTION 'region_unavailable' USING ERRCODE = 'JB030'; END IF;
  SELECT c.code, c.minor_digits INTO q.currency, q.minor_digits
    FROM billing.price_region r JOIN billing.currency c ON c.code = r.currency WHERE r.id = q.region_id;
  q.price_minor := billing.active_price(q.plan_id, q.region_id, q.billing_interval);
  IF q.price_minor IS NULL THEN RAISE EXCEPTION 'price_unavailable' USING ERRCODE = 'JB030'; END IF;
  q.credit_minor := 0;

  IF q.kind IS NULL THEN
    IF cur.id IS NULL THEN
      q.kind := 'start';
    ELSIF q.plan_id = last.plan_id AND q.billing_interval = last.billing_interval THEN
      IF s.scheduled_plan_id IS NULL THEN RAISE EXCEPTION 'already_on_plan' USING ERRCODE = 'JB030'; END IF;
      q.kind := 'keep';
    ELSE
      -- Comparaison à période égale, aux prix actuels ; à défaut, au prix payé ramené à la période.
      v_cur_price  := billing.reference_price(cur.id, q.region_id, q.billing_interval);
      v_last_price := billing.reference_price(last.id, q.region_id, q.billing_interval);
      IF q.price_minor > 0 AND NOT (cur.billing_interval = 'year' AND q.billing_interval = 'month')
         AND q.price_minor >= v_cur_price
         AND (q.price_minor > v_last_price
              OR q.plan_id = last.plan_id AND last.billing_interval = 'month' AND q.billing_interval = 'year') THEN
        q.kind := 'upgrade';
      ELSIF last.starts_at > now() THEN
        RAISE EXCEPTION 'already_renewed' USING ERRCODE = 'JB030';
      ELSE
        q.kind := 'schedule';
      END IF;
    END IF;
  END IF;

  IF q.kind = 'upgrade' THEN
    SELECT COALESCE(sum(floor(p.value_minor * extract(epoch FROM p.ends_at - greatest(p.starts_at, now()))
                              / extract(epoch FROM p.ends_at - p.starts_at))), 0)::bigint
      INTO q.credit_minor
      FROM billing.paid_period p WHERE p.company_id = p_company AND p.superseded_at IS NULL AND p.ends_at > now();
  END IF;
  q.total_minor := CASE WHEN q.kind IN ('schedule','keep') THEN 0 ELSE greatest(q.price_minor - q.credit_minor, 0) END;
  SELECT n.starts_at, n.ends_at INTO q.starts_at, q.ends_at
    FROM billing.next_period(p_company, q.kind, q.billing_interval, q.price_minor, q.credit_minor) n;
  IF q.kind = 'keep' THEN q.starts_at := last.starts_at; q.ends_at := last.ends_at; END IF;
  RETURN q;
END $$;

CREATE FUNCTION billing.active_price(p_plan uuid, p_region uuid, p_interval text) RETURNS bigint
LANGUAGE sql STABLE AS
$$ SELECT amount_minor FROM billing.plan_price
   WHERE plan_id = p_plan AND region_id = p_region AND billing_interval = p_interval AND is_active $$;

CREATE FUNCTION billing.reference_price(p_period uuid, p_region uuid, p_interval text) RETURNS bigint
LANGUAGE sql STABLE AS
$$ SELECT COALESCE(billing.active_price(p.plan_id, p_region, p_interval),
          CASE WHEN p.billing_interval = p_interval THEN i.price_minor
               WHEN p_interval = 'year' THEN i.price_minor * 12 ELSE i.price_minor / 12 END)
   FROM billing.paid_period p JOIN billing.invoice i ON i.id = p.invoice_id WHERE p.id = p_period $$;

-- ---------------------------------------------------------------------
-- Écriture (SECURITY DEFINER)
-- ---------------------------------------------------------------------
-- Règlement d'une facture : unique porte d'entrée vers une période payée. Idempotent.
-- Renvoie false si la facture était déjà réglée. Le montant encaissé doit être exact.
CREATE FUNCTION billing.settle_invoice(p_invoice uuid, p_amount_minor bigint, p_currency text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, billing AS
$$
DECLARE
  inv billing.invoice%ROWTYPE; s billing.subscription%ROWTYPE; n record;
  v_from_plan uuid; v_year integer := extract(year FROM now() AT TIME ZONE 'UTC'); v_number integer;
BEGIN
  -- Même ordre de verrouillage partout : abonnement, puis facture.
  SELECT x.* INTO s FROM billing.subscription x
   WHERE x.company_id = (SELECT i.company_id FROM billing.invoice i WHERE i.id = p_invoice) FOR UPDATE;
  SELECT i.* INTO inv FROM billing.invoice i WHERE i.id = p_invoice FOR UPDATE;
  IF inv.id IS NULL THEN RAISE EXCEPTION 'invoice_not_found' USING ERRCODE = 'JB031'; END IF;
  IF p_amount_minor IS DISTINCT FROM inv.total_minor OR p_currency IS DISTINCT FROM inv.currency::text THEN
    RAISE EXCEPTION 'amount_mismatch' USING ERRCODE = 'JB031';
  END IF;
  IF inv.status = 'paid' THEN RETURN false; END IF;
  IF inv.status <> 'open' THEN RAISE EXCEPTION 'invoice_not_open' USING ERRCODE = 'JB031'; END IF;

  v_from_plan := billing.current_plan(inv.company_id);
  SELECT * INTO n FROM billing.next_period(inv.company_id, inv.kind, inv.billing_interval, inv.price_minor, inv.credit_minor);
  IF inv.kind = 'upgrade' THEN
    UPDATE billing.paid_period SET superseded_at = now()
     WHERE company_id = inv.company_id AND superseded_at IS NULL AND ends_at > now();
  END IF;

  INSERT INTO billing.invoice_counter AS c (year, last_number) VALUES (v_year, 1)
    ON CONFLICT (year) DO UPDATE SET last_number = c.last_number + 1 RETURNING c.last_number INTO v_number;
  UPDATE billing.invoice SET status = 'paid', paid_at = now(), issued_at = now(),
         invoice_number = format('JBL-%s-%s', v_year, lpad(v_number::text, greatest(6, length(v_number::text)), '0')),
         period_start = n.starts_at, period_end = n.ends_at
   WHERE id = inv.id;
  INSERT INTO billing.paid_period (company_id, invoice_id, plan_id, billing_interval, value_minor,
                                   starts_at, ends_at, grace_ends_at, anchor_day)
  SELECT inv.company_id, inv.id, inv.plan_id, inv.billing_interval, greatest(inv.price_minor, inv.credit_minor),
         n.starts_at, n.ends_at, n.ends_at + make_interval(days => st.grace_days), n.anchor_day
    FROM billing.settings st;
  UPDATE billing.subscription SET status = CASE WHEN status = 'suspended' THEN status ELSE 'active' END,
         region_id = COALESCE(region_id, inv.region_id), cancel_at_period_end = false, canceled_at = NULL,
         scheduled_plan_id = NULL, scheduled_interval = NULL
   WHERE id = s.id;
  INSERT INTO billing.subscription_event (company_id, subscription_id, event_type, from_plan_id, to_plan_id, from_status, to_status, payload)
  VALUES (inv.company_id, s.id, 'invoice.settled', v_from_plan, inv.plan_id, s.status, 'active',
          jsonb_build_object('invoiceId', inv.id, 'kind', inv.kind));
  RETURN true;
END $$;

-- Demande de changement ou de renouvellement (p_plan NULL) pour l'entreprise du contexte.
-- Crée une facture à payer, ou enregistre un passage inférieur. Une demande identique
-- encore valable est réutilisée ; toute autre facture en attente est annulée.
CREATE FUNCTION billing.request_change(p_plan uuid, p_interval text, OUT o_kind text, OUT o_invoice_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, billing AS
$$
DECLARE v_company uuid := app.current_company(); s billing.subscription%ROWTYPE; q billing.change_quote;
BEGIN
  SELECT x.* INTO s FROM billing.subscription x WHERE x.company_id = v_company FOR UPDATE;
  q := billing.quote_change(v_company, p_plan, p_interval);
  o_kind := q.kind;

  IF q.kind NOT IN ('schedule','keep') THEN
    SELECT i.id INTO o_invoice_id FROM billing.invoice i
     WHERE i.company_id = v_company AND i.status = 'open' AND i.expires_at > now() AND i.kind = q.kind
       AND i.plan_id = q.plan_id AND i.billing_interval = q.billing_interval
       AND i.price_minor = q.price_minor AND i.region_id = q.region_id;
    IF o_invoice_id IS NOT NULL THEN RETURN; END IF;
  END IF;
  UPDATE billing.invoice SET status = 'void' WHERE company_id = v_company AND status = 'open';

  IF q.kind IN ('schedule','keep') THEN
    UPDATE billing.subscription SET cancel_at_period_end = false, canceled_at = NULL,
           scheduled_plan_id  = CASE WHEN q.kind = 'schedule' THEN q.plan_id END,
           scheduled_interval = CASE WHEN q.kind = 'schedule' THEN q.billing_interval END
     WHERE id = s.id;
    INSERT INTO billing.subscription_event (company_id, subscription_id, event_type, from_plan_id, to_plan_id)
    VALUES (v_company, s.id, 'change.' || q.kind, billing.current_plan(v_company), q.plan_id);
    RETURN;
  END IF;

  INSERT INTO billing.invoice (company_id, subscription_id, status, kind, plan_id, billing_interval, region_id, currency,
         price_minor, credit_minor, subtotal_minor, total_minor, period_start, period_end, expires_at, plan_name, buyer_name, buyer_country)
  SELECT v_company, s.id, 'open', q.kind, q.plan_id, q.billing_interval, q.region_id, q.currency,
         q.price_minor, q.credit_minor, q.total_minor, q.total_minor, q.starts_at, q.ends_at, now() + interval '24 hours',
         p.name, c.legal_name, c.country_code
    FROM billing.plan p, platform.company c WHERE p.id = q.plan_id AND c.id = v_company
  RETURNING id INTO o_invoice_id;
  -- Rien à encaisser (prix nul ou temps restant suffisant) : effet immédiat.
  IF q.total_minor = 0 THEN PERFORM billing.settle_invoice(o_invoice_id, 0, q.currency); END IF;
END $$;

-- Résiliation à la fin de la période payée, ou annulation de cette résiliation.
CREATE FUNCTION billing.set_cancellation(p_cancel boolean) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, billing AS
$$
DECLARE v_company uuid := app.current_company(); s billing.subscription%ROWTYPE;
BEGIN
  SELECT x.* INTO s FROM billing.subscription x WHERE x.company_id = v_company FOR UPDATE;
  IF billing.subscription_state(v_company) IS DISTINCT FROM 'active' THEN
    RAISE EXCEPTION 'no_active_subscription' USING ERRCODE = 'JB030';
  END IF;
  IF s.cancel_at_period_end = p_cancel THEN RETURN; END IF;
  UPDATE billing.subscription SET cancel_at_period_end = p_cancel, canceled_at = CASE WHEN p_cancel THEN now() END,
         scheduled_plan_id = NULL, scheduled_interval = NULL WHERE id = s.id;
  IF p_cancel THEN UPDATE billing.invoice SET status = 'void' WHERE company_id = v_company AND status = 'open'; END IF;
  INSERT INTO billing.subscription_event (company_id, subscription_id, event_type)
  VALUES (v_company, s.id, CASE WHEN p_cancel THEN 'cancellation.requested' ELSE 'cancellation.withdrawn' END);
END $$;

-- ---------------------------------------------------------------------
-- Droits
-- ---------------------------------------------------------------------
REVOKE INSERT, UPDATE ON billing.subscription, billing.invoice, billing.payment_attempt,
  billing.subscription_event, billing.psp_event FROM jobly_app;
REVOKE SELECT ON billing.psp_event FROM jobly_app;   -- sans company_id : événements de toutes les entreprises
GRANT SELECT ON billing.paid_period TO jobly_app;

REVOKE ALL ON FUNCTION billing.subscription_state(uuid), billing.current_plan(uuid), billing.company_region(uuid),
  billing.add_interval(timestamptz, text, integer), billing.next_period(uuid, text, text, bigint, bigint),
  billing.quote_change(uuid, uuid, text), billing.active_price(uuid, uuid, text), billing.reference_price(uuid, uuid, text),
  billing.settle_invoice(uuid, bigint, text), billing.request_change(uuid, text), billing.set_cancellation(boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION billing.subscription_state(uuid), billing.current_plan(uuid), billing.company_region(uuid),
  billing.add_interval(timestamptz, text, integer), billing.next_period(uuid, text, text, bigint, bigint),
  billing.quote_change(uuid, uuid, text), billing.active_price(uuid, uuid, text), billing.reference_price(uuid, uuid, text),
  billing.request_change(uuid, text), billing.set_cancellation(boolean) TO jobly_app;
