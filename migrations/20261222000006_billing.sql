-- Up Migration
-- =====================================================================
-- Jobly — 006 Billing : formules, abonnements, entitlements
-- Concerne UNIQUEMENT l'abonnement des entreprises à Jobly (via un prestataire
-- de paiement externe). Les rémunérations des collaborateurs n'ont aucun
-- lien avec ce schéma.
-- Les formules, prix et limites sont des DONNÉES (aucune limite en dur).
-- =====================================================================

CREATE TABLE billing.plan (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code        text NOT NULL UNIQUE,
  name        text NOT NULL,
  description text,
  is_public   boolean NOT NULL DEFAULT true,
  is_active   boolean NOT NULL DEFAULT true,
  sort_order  integer NOT NULL DEFAULT 0,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE billing.plan_price (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  plan_id          uuid NOT NULL REFERENCES billing.plan(id),
  billing_interval text NOT NULL CHECK (billing_interval IN ('month','year')),
  currency         char(3) NOT NULL,
  amount_minor     bigint NOT NULL CHECK (amount_minor >= 0),   -- centimes
  country_code     char(2),
  psp_price_id     text,
  is_active        boolean NOT NULL DEFAULT true,
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX plan_price_unique ON billing.plan_price
  (plan_id, billing_interval, currency, COALESCE(country_code, '--')) WHERE is_active;

-- Catalogue des droits : toute clé d'entitlement est déclarée ici.
-- Convention : JSON null = illimité ; clé absente d'un plan = valeur par défaut.
CREATE TABLE billing.entitlement_definition (
  key           text PRIMARY KEY,
  description   text NOT NULL,
  value_type    text NOT NULL CHECK (value_type IN ('integer','boolean','text','json')),
  default_value jsonb NOT NULL
);

CREATE TABLE billing.plan_entitlement (
  plan_id uuid NOT NULL REFERENCES billing.plan(id),
  key     text NOT NULL REFERENCES billing.entitlement_definition(key),
  value   jsonb NOT NULL,
  PRIMARY KEY (plan_id, key)
);

CREATE TABLE billing.subscription (
  company_id           uuid NOT NULL UNIQUE REFERENCES platform.company(id),
  id                   uuid NOT NULL DEFAULT gen_random_uuid(),
  plan_id              uuid NOT NULL REFERENCES billing.plan(id),
  billing_interval     text NOT NULL CHECK (billing_interval IN ('month','year')),
  status               text NOT NULL CHECK (status IN
    ('trialing','active','past_due','grace','restricted','suspended','canceled','expired')),
  trial_ends_at        timestamptz,
  current_period_start timestamptz,
  current_period_end   timestamptz,
  grace_ends_at        timestamptz,
  cancel_at_period_end boolean NOT NULL DEFAULT false,
  canceled_at          timestamptz,
  psp_customer_id      text,
  psp_subscription_id  text UNIQUE,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (id),
  UNIQUE (company_id, id)
);

-- Dérogations commerciales (Enterprise, geste commercial), posées par le support.
CREATE TABLE billing.entitlement_override (
  company_id uuid NOT NULL REFERENCES platform.company(id),
  id         uuid NOT NULL DEFAULT gen_random_uuid(),
  key        text NOT NULL REFERENCES billing.entitlement_definition(key),
  value      jsonb NOT NULL,
  reason     text NOT NULL,
  expires_at timestamptz,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (id)
);

CREATE TABLE billing.subscription_event (
  company_id     uuid NOT NULL,
  id             uuid NOT NULL DEFAULT gen_random_uuid(),
  subscription_id uuid NOT NULL,
  event_type     text NOT NULL,
  from_plan_id   uuid REFERENCES billing.plan(id),
  to_plan_id     uuid REFERENCES billing.plan(id),
  from_status    text,
  to_status      text,
  payload        jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (id),
  FOREIGN KEY (company_id, subscription_id) REFERENCES billing.subscription(company_id, id)
);
CALL app.make_append_only('billing.subscription_event');

CREATE TABLE billing.invoice (
  company_id      uuid NOT NULL,
  id              uuid NOT NULL DEFAULT gen_random_uuid(),
  subscription_id uuid NOT NULL,
  invoice_number  text UNIQUE,
  status          text NOT NULL CHECK (status IN ('draft','open','paid','void','uncollectible')),
  currency        char(3) NOT NULL,
  subtotal_minor  bigint NOT NULL CHECK (subtotal_minor >= 0),
  tax_minor       bigint NOT NULL DEFAULT 0 CHECK (tax_minor >= 0),
  total_minor     bigint NOT NULL CHECK (total_minor >= 0),
  period_start    timestamptz,
  period_end      timestamptz,
  issued_at       timestamptz,
  due_at          timestamptz,
  paid_at         timestamptz,
  psp_invoice_id  text UNIQUE,
  pdf_file_id     uuid,
  created_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (id),
  UNIQUE (company_id, id),
  FOREIGN KEY (company_id, subscription_id) REFERENCES billing.subscription(company_id, id),
  FOREIGN KEY (company_id, pdf_file_id) REFERENCES platform.file_object(company_id, id),
  CHECK (total_minor = subtotal_minor + tax_minor)
);

CREATE TABLE billing.payment_attempt (
  company_id     uuid NOT NULL,
  id             uuid NOT NULL DEFAULT gen_random_uuid(),
  invoice_id     uuid NOT NULL,
  status         text NOT NULL CHECK (status IN ('pending','requires_action','succeeded','failed')),
  amount_minor   bigint NOT NULL CHECK (amount_minor >= 0),
  currency       char(3) NOT NULL,
  failure_code   text,
  psp_payment_id text UNIQUE,
  created_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (id),
  FOREIGN KEY (company_id, invoice_id) REFERENCES billing.invoice(company_id, id)
);

-- Webhooks du prestataire : signés, idempotents (psp_event_id unique).
CREATE TABLE billing.psp_event (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  psp_event_id text NOT NULL UNIQUE,
  event_type   text NOT NULL,
  payload      jsonb NOT NULL,
  received_at  timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz,
  error        text
);

-- ---------------------------------------------------------------------
-- Point d'accès unique aux droits : dérogation > formule > valeur par défaut.
-- ---------------------------------------------------------------------
CREATE FUNCTION billing.entitlement(p_company uuid, p_key text) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, billing AS
$$
  SELECT COALESCE(
    (SELECT o.value FROM billing.entitlement_override o
      WHERE o.company_id = p_company AND o.key = p_key
        AND (o.expires_at IS NULL OR o.expires_at > now())
      ORDER BY o.created_at DESC LIMIT 1),
    (SELECT pe.value FROM billing.subscription s
       JOIN billing.plan_entitlement pe ON pe.plan_id = s.plan_id AND pe.key = p_key
      WHERE s.company_id = p_company),
    (SELECT d.default_value FROM billing.entitlement_definition d WHERE d.key = p_key)
  )
$$;

-- États d'abonnement qui autorisent les créations (collaborateurs, etc.).
CREATE FUNCTION billing.allows_creation(p_status text) RETURNS boolean
LANGUAGE sql IMMUTABLE AS
$$ SELECT p_status IN ('trialing','active','past_due','grace') $$;

-- ---------------------------------------------------------------------
-- Limite de collaborateurs : appliquée dans la MÊME transaction que la
-- création, avec verrou sur l'abonnement (pas de course entre deux admins).
-- Sont comptés les collaborateurs non archivés (hypothèse à valider, décision 7).
-- Aucune suppression automatique : seule la création/réactivation est bloquée.
-- ---------------------------------------------------------------------
CREATE FUNCTION billing.enforce_employee_limit() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, billing, hr AS
$$
DECLARE v_status text; v_limit jsonb; v_count integer;
BEGIN
  IF NEW.status = 'archived' THEN RETURN NEW; END IF;
  IF TG_OP = 'UPDATE' AND OLD.status <> 'archived' THEN RETURN NEW; END IF;

  SELECT s.status INTO v_status
  FROM billing.subscription s WHERE s.company_id = NEW.company_id FOR UPDATE;

  IF v_status IS NULL OR NOT billing.allows_creation(v_status) THEN
    RAISE EXCEPTION 'SUBSCRIPTION_RESTRICTED: création impossible dans l''état %', COALESCE(v_status,'sans abonnement')
      USING ERRCODE = 'JB001';
  END IF;

  v_limit := billing.entitlement(NEW.company_id, 'max_employees');
  IF v_limit IS NULL THEN
    RAISE EXCEPTION 'EMPLOYEE_LIMIT_REACHED' USING ERRCODE = 'JB002';
  ELSIF jsonb_typeof(v_limit) = 'number' THEN
    SELECT count(*) INTO v_count FROM hr.employee e
    WHERE e.company_id = NEW.company_id AND e.status <> 'archived' AND e.id <> NEW.id;
    IF v_count + 1 > (v_limit #>> '{}')::integer THEN
      RAISE EXCEPTION 'EMPLOYEE_LIMIT_REACHED: limite de % collaborateurs atteinte', v_limit #>> '{}'
        USING ERRCODE = 'JB002';
    END IF;
  END IF;  -- JSON null = illimité
  RETURN NEW;
END $$;

CREATE TRIGGER employee_limit_guard
  BEFORE INSERT OR UPDATE OF status ON hr.employee
  FOR EACH ROW EXECUTE FUNCTION billing.enforce_employee_limit();
