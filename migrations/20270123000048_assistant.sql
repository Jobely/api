-- Up Migration
-- Jobly — 048 Jobe, l'assistant des responsables.
--
-- Jobe lit et conseille : il n'écrit rien d'autre que la conversation. Il est désactivé tant que le propriétaire ne l'a pas activé.
-- Une conversation n'est visible que de son auteur, ni du propriétaire ni des RH, et s'efface après 30 jours.
-- Les compteurs sont à part : effacer la conversation ne rend pas de messages.

-- ------------------------------------------------------------------ formules et droits
UPDATE billing.entitlement_definition SET default_value = 'true'::jsonb WHERE key = 'module.ai';
INSERT INTO billing.entitlement_definition (key, description, value_type, default_value)
VALUES ('ai.daily_messages', 'Messages à Jobe par personne et par jour (null = illimité)', 'integer', '10'::jsonb);

INSERT INTO iam.role_permission (role_id, permission_code, scope_rule)
SELECT r.id, 'ai.use', 'assignment' FROM iam.role r WHERE r.is_system AND r.code = 'team_leader'
ON CONFLICT DO NOTHING;

-- ------------------------------------------------------------------ activation par le propriétaire
CREATE TABLE platform.assistant_setting (
  company_id               uuid PRIMARY KEY REFERENCES platform.company(id),
  enabled                  boolean NOT NULL,
  updated_by_membership_id uuid NOT NULL,
  updated_at               timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (company_id, updated_by_membership_id) REFERENCES platform.membership(company_id, id)
);
ALTER TABLE platform.assistant_setting ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform.assistant_setting FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON platform.assistant_setting USING (company_id = app.current_company());
REVOKE ALL ON platform.assistant_setting FROM PUBLIC, jobly_app, jobly_payroll;
GRANT SELECT ON platform.assistant_setting TO jobly_app;

CREATE FUNCTION platform.set_assistant(p_enabled boolean) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS
$$
BEGIN
  IF iam.is_owner(app.current_membership_id()) IS NOT TRUE THEN
    RAISE EXCEPTION 'Réservé au propriétaire' USING ERRCODE = 'JB046';
  END IF;
  INSERT INTO platform.assistant_setting (company_id, enabled, updated_by_membership_id)
  VALUES (app.current_company(), p_enabled, app.current_membership_id())
  ON CONFLICT (company_id) DO UPDATE SET enabled = excluded.enabled, updated_by_membership_id = excluded.updated_by_membership_id, updated_at = now();
END $$;

-- ------------------------------------------------------------------ conversation : une par personne, à elle seule
ALTER TABLE platform.ai_conversation ADD UNIQUE (membership_id);
ALTER TABLE platform.ai_message
  ADD COLUMN seq bigint GENERATED ALWAYS AS IDENTITY,      -- question et réponse ont la même heure
  ADD CONSTRAINT ai_message_length CHECK (length(content) BETWEEN 1 AND 8000);
CREATE INDEX ON platform.ai_message (conversation_id, seq);
CREATE INDEX ON platform.ai_message (created_at);

DROP POLICY tenant_isolation ON platform.ai_conversation;
CREATE POLICY own_conversation ON platform.ai_conversation
  USING (company_id = app.current_company() AND membership_id = app.current_membership_id())
  WITH CHECK (company_id = app.current_company() AND membership_id = app.current_membership_id());
DROP POLICY tenant_isolation ON platform.ai_message;
CREATE POLICY own_message ON platform.ai_message
  USING (company_id = app.current_company() AND EXISTS (
    SELECT 1 FROM platform.ai_conversation c WHERE c.id = conversation_id AND c.membership_id = app.current_membership_id()))
  WITH CHECK (company_id = app.current_company() AND EXISTS (
    SELECT 1 FROM platform.ai_conversation c WHERE c.id = conversation_id AND c.membership_id = app.current_membership_id()));
REVOKE ALL ON platform.ai_conversation, platform.ai_message FROM PUBLIC, jobly_app, jobly_payroll;
GRANT SELECT, INSERT (company_id, membership_id) ON platform.ai_conversation TO jobly_app;
GRANT SELECT, INSERT (company_id, conversation_id, role, content), DELETE ON platform.ai_message TO jobly_app;

-- ------------------------------------------------------------------ compteurs, écrits par les fonctions ci-dessous seulement
CREATE TABLE platform.ai_usage (
  company_id    uuid NOT NULL REFERENCES platform.company(id),
  membership_id uuid NOT NULL,
  used_on       date NOT NULL,                             -- jour de l'entreprise
  messages      integer NOT NULL DEFAULT 0 CHECK (messages >= 0),
  PRIMARY KEY (membership_id, used_on),
  FOREIGN KEY (company_id, membership_id) REFERENCES platform.membership(company_id, id)
);
ALTER TABLE platform.ai_usage ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform.ai_usage FORCE ROW LEVEL SECURITY;
CREATE POLICY own_usage ON platform.ai_usage USING (company_id = app.current_company() AND membership_id = app.current_membership_id());
-- Toutes entreprises confondues : le quota gratuit du fournisseur est commun, et se renouvelle à minuit UTC.
CREATE TABLE platform.ai_daily_total (
  used_on       date PRIMARY KEY,
  messages      integer NOT NULL DEFAULT 0 CHECK (messages >= 0),
  input_tokens  bigint NOT NULL DEFAULT 0,
  output_tokens bigint NOT NULL DEFAULT 0
);
REVOKE ALL ON platform.ai_usage, platform.ai_daily_total FROM PUBLIC, jobly_app, jobly_payroll;
GRANT SELECT ON platform.ai_usage TO jobly_app;
GRANT SELECT ON platform.ai_daily_total TO jobly_platform_admin;

-- Réserve un message AVANT d'appeler le fournisseur : des envois simultanés ne dépassent jamais une limite.
CREATE FUNCTION platform.use_assistant(p_total_limit integer) RETURNS TABLE (o_status text, o_day date, o_total_day date)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS
$$
DECLARE v_company uuid := app.current_company(); v_me uuid := app.current_membership_id(); v_limit integer;
BEGIN
  IF iam.can(v_me, 'ai.use') IS NOT TRUE OR billing.entitlement(v_company, 'module.ai') IS DISTINCT FROM 'true'::jsonb THEN
    RAISE EXCEPTION 'Assistant non autorisé' USING ERRCODE = 'JB046';
  END IF;
  SELECT (now() AT TIME ZONE app.safe_timezone(c.default_timezone))::date INTO STRICT o_day FROM platform.company c WHERE c.id = v_company;
  o_total_day := (now() AT TIME ZONE 'UTC')::date;
  IF NOT EXISTS (SELECT 1 FROM platform.assistant_setting s WHERE s.company_id = v_company AND s.enabled) THEN
    o_status := 'disabled'; RETURN NEXT; RETURN;
  END IF;

  v_limit := NULLIF(billing.entitlement(v_company, 'ai.daily_messages'), 'null'::jsonb)::integer;
  INSERT INTO platform.ai_usage (company_id, membership_id, used_on) VALUES (v_company, v_me, o_day) ON CONFLICT DO NOTHING;
  UPDATE platform.ai_usage u SET messages = u.messages + 1
  WHERE u.membership_id = v_me AND u.used_on = o_day AND (v_limit IS NULL OR u.messages < v_limit);
  IF NOT FOUND THEN o_status := 'limit'; RETURN NEXT; RETURN; END IF;

  INSERT INTO platform.ai_daily_total (used_on) VALUES (o_total_day) ON CONFLICT DO NOTHING;
  UPDATE platform.ai_daily_total t SET messages = t.messages + 1 WHERE t.used_on = o_total_day AND t.messages < p_total_limit;
  IF NOT FOUND THEN
    UPDATE platform.ai_usage u SET messages = u.messages - 1 WHERE u.membership_id = v_me AND u.used_on = o_day;
    o_status := 'exhausted'; RETURN NEXT; RETURN;
  END IF;
  o_status := 'ok'; RETURN NEXT;
END $$;

-- Après l'appel : note la consommation, ou rend le message si aucune réponse n'est venue.
CREATE FUNCTION platform.settle_assistant(p_day date, p_total_day date, p_answered boolean, p_input bigint, p_output bigint) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS
$$
DECLARE v_back integer := CASE WHEN p_answered THEN 0 ELSE 1 END;
BEGIN
  UPDATE platform.ai_usage u SET messages = greatest(u.messages - v_back, 0)
  WHERE u.membership_id = app.current_membership_id() AND u.company_id = app.current_company() AND u.used_on = p_day;
  UPDATE platform.ai_daily_total t SET messages = greatest(t.messages - v_back, 0), input_tokens = t.input_tokens + p_input, output_tokens = t.output_tokens + p_output
  WHERE t.used_on = p_total_day;
END $$;

-- ------------------------------------------------------------------ jours sans déclaration, pour qui voit les heures de la personne
CREATE FUNCTION platform.visible_days_without_hours(p_from date, p_to date) RETURNS TABLE (employee_id uuid, days integer)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS
$$
  SELECT e.id, cardinality(d.days)
  FROM platform.days_without_hours(app.current_company(), p_from, p_to) d
  JOIN hr.employee e ON e.company_id = app.current_company() AND e.membership_id = d.membership_id
  WHERE iam.can(app.current_membership_id(), 'attendance.view', e.id)
$$;

CREATE FUNCTION platform.purge_assistant() RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS
$$
DECLARE v_count integer;
BEGIN
  DELETE FROM platform.ai_message WHERE created_at < now() - interval '30 days';
  GET DIAGNOSTICS v_count = ROW_COUNT;
  DELETE FROM platform.ai_usage WHERE used_on < current_date - 30;
  RETURN v_count;
END $$;

REVOKE ALL ON FUNCTION platform.set_assistant(boolean), platform.use_assistant(integer), platform.settle_assistant(date, date, boolean, bigint, bigint),
  platform.visible_days_without_hours(date, date), platform.purge_assistant() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION platform.set_assistant(boolean), platform.use_assistant(integer), platform.settle_assistant(date, date, boolean, bigint, bigint),
  platform.visible_days_without_hours(date, date) TO jobly_app;
GRANT EXECUTE ON FUNCTION platform.purge_assistant() TO jobly_scheduler;
