-- Up Migration
-- Jobly — 015 Accès lié à l'abonnement.
-- Règle validée : à la fin de l'essai, sans abonnement actif, toutes les actions de
-- l'entreprise sont bloquées (aucune donnée supprimée). La connexion, /me et la gestion
-- de l'abonnement restent possibles : voir DbService.withContext.
-- SECURITY INVOKER volontaire : sous la RLS, l'API ne peut interroger que son entreprise.
CREATE FUNCTION billing.has_active_access(p_company uuid) RETURNS boolean
LANGUAGE sql STABLE AS
$$
  SELECT COALESCE((
    SELECT CASE s.status
      WHEN 'trialing' THEN s.trial_ends_at > now()
      WHEN 'grace'    THEN s.grace_ends_at IS NULL OR s.grace_ends_at > now()
      ELSE billing.allows_creation(s.status)      -- active, past_due
    END
    FROM billing.subscription s WHERE s.company_id = p_company), false)
$$;
REVOKE ALL ON FUNCTION billing.has_active_access(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION billing.has_active_access(uuid) TO jobly_app;

-- Second verrou, en base : la création de collaborateurs suit la même règle
-- (auparavant, un essai terminé restait « trialing » et autorisait les créations).
CREATE OR REPLACE FUNCTION billing.enforce_employee_limit() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, billing, hr AS
$$
DECLARE v_status text; v_limit jsonb; v_count integer;
BEGIN
  IF NEW.status = 'archived' THEN RETURN NEW; END IF;
  IF TG_OP = 'UPDATE' AND OLD.status <> 'archived' THEN RETURN NEW; END IF;

  SELECT s.status INTO v_status
  FROM billing.subscription s WHERE s.company_id = NEW.company_id FOR UPDATE;

  IF NOT billing.has_active_access(NEW.company_id) THEN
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
