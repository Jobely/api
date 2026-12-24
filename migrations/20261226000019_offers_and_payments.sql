-- Up Migration
-- Jobly — 019 Offres de lancement et paiements.

-- ---------------------------------------------------------------------
-- Offres de lancement (décision du 24/12/2026) : la même offre pour tous les pays.
-- Ce sont des données de départ : tout se modifie ensuite dans l'espace admin.
-- ---------------------------------------------------------------------
UPDATE billing.plan SET name = 'Basique'    WHERE code = 'starter';
UPDATE billing.plan SET name = 'Startup'    WHERE code = 'business';
UPDATE billing.plan SET name = 'Max'        WHERE code = 'professional';
UPDATE billing.plan SET name = 'Sur mesure' WHERE code = 'enterprise';   -- sans prix : « nous contacter »
UPDATE billing.plan_entitlement SET value = '100'::jsonb
 WHERE key = 'max_employees' AND plan_id = (SELECT id FROM billing.plan WHERE code = 'professional');

INSERT INTO billing.price_region (code, name, currency) VALUES ('standard', 'Offre standard', 'EUR');
UPDATE billing.settings SET default_region_id = (SELECT id FROM billing.price_region WHERE code = 'standard')
 WHERE default_region_id IS NULL;

-- UEMOA : même offre, en francs CFA (parité fixe 1 € = 655,957 F, arrondi à la dizaine) car
-- le mobile money n'encaisse que cette monnaie.
INSERT INTO billing.plan_price (plan_id, billing_interval, currency, amount_minor, region_id)
SELECT p.id, 'month', r.currency, v.amount, r.id
FROM (VALUES ('starter','standard',1500), ('business','standard',3000), ('professional','standard',5000),
             ('starter','uemoa',9840), ('business','uemoa',19680), ('professional','uemoa',32800)) v(plan, region, amount)
JOIN billing.plan p ON p.code = v.plan JOIN billing.price_region r ON r.code = v.region
ON CONFLICT DO NOTHING;

-- ---------------------------------------------------------------------
-- Paiements : communs à tous les prestataires.
-- ---------------------------------------------------------------------
ALTER TABLE billing.payment_attempt
  ADD COLUMN provider text NOT NULL,
  ADD COLUMN checkout_url text,
  ADD COLUMN expires_at timestamptz,
  ADD COLUMN completed_at timestamptz,
  -- Argent reçu sans pouvoir l'affecter (facture remplacée, double paiement, montant inexact).
  ADD COLUMN needs_review boolean NOT NULL DEFAULT false,
  ADD COLUMN review_reason text,
  DROP CONSTRAINT payment_attempt_psp_payment_id_key,
  ADD CONSTRAINT payment_attempt_provider_payment_key UNIQUE (provider, psp_payment_id);
CREATE INDEX payment_attempt_invoice ON billing.payment_attempt (invoice_id, created_at DESC);
CREATE INDEX payment_attempt_review ON billing.payment_attempt (created_at) WHERE needs_review;
ALTER TABLE billing.psp_event
  ADD COLUMN provider text NOT NULL,
  DROP CONSTRAINT psp_event_psp_event_id_key,
  ADD CONSTRAINT psp_event_provider_event_key UNIQUE (provider, psp_event_id);

-- Rôle du seul module de paiement, activé par SET LOCAL ROLE (jamais par héritage).
DO $do$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'jobly_billing') THEN
    CREATE ROLE jobly_billing NOLOGIN NOSUPERUSER NOBYPASSRLS;
  END IF;
END $do$;
GRANT jobly_billing TO jobly_api WITH INHERIT FALSE, SET TRUE;
GRANT USAGE ON SCHEMA billing TO jobly_billing;

-- Ouvre une tentative pour une facture de l'entreprise du contexte, ou réutilise la page en cours.
CREATE FUNCTION billing.create_payment_attempt(p_invoice uuid, p_provider text)
RETURNS TABLE (o_id uuid, o_amount_minor bigint, o_currency text, o_plan_name text, o_checkout_url text, o_expires_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, billing AS
$$
DECLARE inv billing.invoice%ROWTYPE; a billing.payment_attempt%ROWTYPE;
BEGIN
  PERFORM 1 FROM billing.subscription x WHERE x.company_id = app.current_company() FOR UPDATE;
  SELECT i.* INTO inv FROM billing.invoice i WHERE i.id = p_invoice AND i.company_id = app.current_company();
  IF inv.id IS NULL OR inv.status <> 'open' OR inv.expires_at <= now() THEN
    RAISE EXCEPTION 'invoice_not_payable' USING ERRCODE = 'JB030';
  END IF;
  SELECT x.* INTO a FROM billing.payment_attempt x
   WHERE x.invoice_id = inv.id AND x.provider = p_provider AND x.status = 'pending'
   ORDER BY x.created_at DESC LIMIT 1;
  IF a.checkout_url IS NULL AND a.created_at > now() - interval '30 seconds' THEN
    -- Double clic : une page de paiement est en cours d'ouverture. Deux pages = risque de payer deux fois.
    RAISE EXCEPTION 'payment_in_progress' USING ERRCODE = 'JB030';
  END IF;
  IF a.checkout_url IS NULL OR a.expires_at <= now() THEN
    INSERT INTO billing.payment_attempt (company_id, invoice_id, status, amount_minor, currency, provider)
    VALUES (inv.company_id, inv.id, 'pending', inv.total_minor, inv.currency, p_provider) RETURNING * INTO a;
  END IF;
  RETURN QUERY SELECT a.id, a.amount_minor, a.currency::text, inv.plan_name, a.checkout_url, a.expires_at;
END $$;

-- Enregistre la page de paiement ouverte chez le prestataire ; p_psp_payment_id NULL = échec d'ouverture.
CREATE FUNCTION billing.attach_checkout(p_attempt uuid, p_psp_payment_id text, p_url text, p_expires_at timestamptz) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, billing AS
$$
  UPDATE billing.payment_attempt SET psp_payment_id = p_psp_payment_id, checkout_url = p_url, expires_at = p_expires_at,
         status = CASE WHEN p_psp_payment_id IS NULL THEN 'failed' ELSE status END,
         failure_code = CASE WHEN p_psp_payment_id IS NULL THEN 'provider_unavailable' END
   WHERE id = p_attempt AND company_id = app.current_company() AND status = 'pending' AND psp_payment_id IS NULL
$$;

-- Résultat d'un paiement, RELU auprès du prestataire par l'API (jamais cru sur parole d'un webhook).
-- Idempotent. Renvoie : settled, recorded, already_processed, needs_review, unknown_payment.
CREATE FUNCTION billing.record_payment(
  p_provider text, p_event_id text, p_event_type text, p_attempt uuid, p_psp_payment_id text,
  p_status text, p_amount_minor bigint, p_currency text) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, billing AS
$$
DECLARE a billing.payment_attempt%ROWTYPE; inv billing.invoice%ROWTYPE; v_reason text; v_result text;
BEGIN
  IF p_status NOT IN ('pending','succeeded','failed') THEN RAISE EXCEPTION 'statut inconnu : %', p_status; END IF;
  -- Même ordre de verrouillage que settle_invoice : abonnement, puis le reste.
  PERFORM 1 FROM billing.subscription x
    WHERE x.company_id = (SELECT y.company_id FROM billing.payment_attempt y WHERE y.id = p_attempt) FOR UPDATE;
  SELECT x.* INTO a FROM billing.payment_attempt x WHERE x.id = p_attempt AND x.provider = p_provider FOR UPDATE;

  IF a.id IS NULL OR a.psp_payment_id <> p_psp_payment_id THEN
    v_result := 'unknown_payment';
  ELSIF a.status = 'succeeded' THEN
    v_result := 'already_processed';
  ELSIF p_status = 'pending' THEN
    v_result := 'recorded';
  ELSIF p_status = 'failed' THEN
    UPDATE billing.payment_attempt SET status = 'failed', failure_code = 'declined', completed_at = now(),
           psp_payment_id = p_psp_payment_id WHERE id = a.id;
    v_result := 'recorded';
  ELSE
    SELECT i.* INTO inv FROM billing.invoice i WHERE i.id = a.invoice_id FOR UPDATE;
    v_reason := CASE WHEN p_amount_minor IS DISTINCT FROM inv.total_minor OR p_currency IS DISTINCT FROM inv.currency::text THEN 'amount_mismatch'
                     WHEN inv.status = 'paid' THEN 'already_paid'
                     WHEN inv.status <> 'open' THEN 'invoice_replaced' END;
    UPDATE billing.payment_attempt SET status = 'succeeded', failure_code = NULL, completed_at = now(),
           psp_payment_id = p_psp_payment_id, needs_review = v_reason IS NOT NULL, review_reason = v_reason WHERE id = a.id;
    IF v_reason IS NULL THEN
      PERFORM billing.settle_invoice(inv.id, p_amount_minor, p_currency);
      v_result := 'settled';
    ELSE
      INSERT INTO billing.subscription_event (company_id, subscription_id, event_type, payload)
      VALUES (inv.company_id, inv.subscription_id, 'payment.needs_review', jsonb_build_object('attemptId', a.id, 'reason', v_reason));
      v_result := 'needs_review';
    END IF;
  END IF;

  IF p_event_id IS NOT NULL THEN
    INSERT INTO billing.psp_event (provider, psp_event_id, event_type, payload, processed_at, error)
    VALUES (p_provider, p_event_id, p_event_type, jsonb_build_object('paymentId', p_psp_payment_id, 'status', p_status), now(),
            CASE WHEN v_result IN ('unknown_payment','needs_review') THEN COALESCE(v_reason, v_result) END)
    ON CONFLICT (provider, psp_event_id) DO NOTHING;
  END IF;
  RETURN v_result;
END $$;

-- Paiements à traiter à la main (remboursement, geste commercial), pour l'espace admin.
CREATE FUNCTION billing.payments_to_review()
RETURNS TABLE (id uuid, "companyName" text, reason text, provider text, "providerPaymentId" text, "invoiceId" uuid,
               minor text, digits integer, currency text, "completedAt" timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, billing AS
$$
  SELECT a.id, c.display_name, a.review_reason, a.provider, a.psp_payment_id, a.invoice_id,
         a.amount_minor::text, cur.minor_digits::integer, a.currency::text, a.completed_at
  FROM billing.payment_attempt a JOIN platform.company c ON c.id = a.company_id JOIN billing.currency cur ON cur.code = a.currency
  WHERE a.needs_review ORDER BY a.completed_at
$$;
CREATE FUNCTION billing.close_payment_review(p_attempt uuid) RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, billing AS
$$ WITH u AS (UPDATE billing.payment_attempt SET needs_review = false WHERE id = p_attempt AND needs_review RETURNING 1) SELECT EXISTS (SELECT 1 FROM u) $$;

REVOKE ALL ON FUNCTION billing.create_payment_attempt(uuid, text), billing.attach_checkout(uuid, text, text, timestamptz),
  billing.record_payment(text, text, text, uuid, text, text, bigint, text), billing.payments_to_review(), billing.close_payment_review(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION billing.create_payment_attempt(uuid, text), billing.attach_checkout(uuid, text, text, timestamptz) TO jobly_app;
GRANT EXECUTE ON FUNCTION billing.record_payment(text, text, text, uuid, text, text, bigint, text) TO jobly_billing;
GRANT EXECUTE ON FUNCTION billing.payments_to_review(), billing.close_payment_review(uuid) TO jobly_platform_admin;
