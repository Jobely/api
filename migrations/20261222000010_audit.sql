-- Up Migration
-- =====================================================================
-- Jobly — 010 Audit : journal append-only, chaîné par hachage (par entreprise)
-- À journaliser : consultation/modification/validation/export de données
-- salariales, changements de rôles, validations d'heures, accès refusés, etc.
-- 'details' ne doit jamais contenir de montant ni de secret (rejeté par CHECK).
-- =====================================================================

CREATE TABLE audit.audit_log (
  id                 bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id         uuid REFERENCES platform.company(id),   -- NULL = événement plateforme
  occurred_at        timestamptz NOT NULL DEFAULT now(),
  actor_user_id      uuid,
  actor_membership_id uuid,
  action             text NOT NULL,        -- ex. 'payroll.estimate.view', 'iam.role.assign'
  resource_type      text,
  resource_id        uuid,
  outcome            text NOT NULL DEFAULT 'success' CHECK (outcome IN ('success','denied','failure')),
  ip_address         inet,
  user_agent         text,
  correlation_id     uuid,
  details            jsonb NOT NULL DEFAULT '{}'::jsonb,
  prev_hash          bytea,
  row_hash           bytea NOT NULL,
  CHECK (NOT (details ?| ARRAY['amount','amount_minor','salary','rate','iban','password','token','secret']))
);
CREATE INDEX ON audit.audit_log (company_id, occurred_at DESC);
CREATE INDEX ON audit.audit_log (company_id, resource_type, resource_id);
CREATE INDEX ON audit.audit_log (company_id, actor_membership_id, occurred_at DESC);

CREATE FUNCTION audit.chain_hash() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, audit AS
$$
DECLARE v_prev bytea;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(COALESCE(NEW.company_id::text, 'platform'), 7));
  SELECT l.row_hash INTO v_prev FROM audit.audit_log l
  WHERE l.company_id IS NOT DISTINCT FROM NEW.company_id
  ORDER BY l.id DESC LIMIT 1;
  NEW.prev_hash := v_prev;
  NEW.row_hash := digest(
    COALESCE(v_prev, '\x'::bytea) || convert_to(concat_ws('|',
      COALESCE(NEW.company_id::text, ''), NEW.occurred_at::text,
      COALESCE(NEW.actor_membership_id::text, ''), NEW.action,
      COALESCE(NEW.resource_type, ''), COALESCE(NEW.resource_id::text, ''),
      NEW.outcome, NEW.details::text), 'UTF8'),
    'sha256');
  RETURN NEW;
END $$;
CREATE TRIGGER audit_chain BEFORE INSERT ON audit.audit_log
  FOR EACH ROW EXECUTE FUNCTION audit.chain_hash();

CALL app.make_append_only('audit.audit_log');

-- Vérifie l'intégrité de la chaîne d'une entreprise (true = intacte).
CREATE FUNCTION audit.verify_chain(p_company uuid) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, audit AS
$$
DECLARE r record; v_prev bytea := NULL; v_expected bytea;
BEGIN
  FOR r IN SELECT * FROM audit.audit_log l
           WHERE l.company_id IS NOT DISTINCT FROM p_company ORDER BY l.id
  LOOP
    IF r.prev_hash IS DISTINCT FROM v_prev THEN RETURN false; END IF;
    v_expected := digest(
      COALESCE(v_prev, '\x'::bytea) || convert_to(concat_ws('|',
        COALESCE(r.company_id::text, ''), r.occurred_at::text,
        COALESCE(r.actor_membership_id::text, ''), r.action,
        COALESCE(r.resource_type, ''), COALESCE(r.resource_id::text, ''),
        r.outcome, r.details::text), 'UTF8'),
      'sha256');
    IF v_expected IS DISTINCT FROM r.row_hash THEN RETURN false; END IF;
    v_prev := r.row_hash;
  END LOOP;
  RETURN true;
END $$;
