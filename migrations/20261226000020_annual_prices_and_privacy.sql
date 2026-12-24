-- Up Migration
-- Jobly — 020 Prix annuels et politique de confidentialité.

-- Prix annuel = 12 mois moins 10 % (décision du 24/12/2026), pour toutes les offres et régions livrées.
-- Donnée de départ : modifiable dans l'espace admin. Un prix annuel déjà fixé n'est pas touché.
INSERT INTO billing.plan_price (plan_id, billing_interval, currency, amount_minor, region_id)
SELECT m.plan_id, 'year', m.currency, round(m.amount_minor * 12 * 0.9), m.region_id
FROM billing.plan_price m
JOIN billing.plan p ON p.id = m.plan_id AND p.code IN ('starter','business','professional')
JOIN billing.price_region r ON r.id = m.region_id AND r.code IN ('standard','uemoa')
WHERE m.billing_interval = 'month' AND m.is_active
ON CONFLICT DO NOTHING;

-- Version de la politique de confidentialité que l'invité a déclaré avoir lue (preuve, avec accepted_at).
ALTER TABLE platform.invitation ADD COLUMN privacy_policy_version text;

CREATE FUNCTION platform.accept_invitation(p_hash bytea, p_user uuid, p_password_hash text, p_policy_version text)
RETURNS TABLE (o_user_id uuid, o_company_id uuid, o_membership_id uuid, o_company_name text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS
$$
BEGIN
  IF COALESCE(p_policy_version, '') = '' THEN RAISE EXCEPTION 'Version de la politique manquante'; END IF;
  RETURN QUERY SELECT * FROM platform.accept_invitation(p_hash, p_user, p_password_hash);
  UPDATE platform.invitation SET privacy_policy_version = p_policy_version WHERE token_hash = p_hash;
END $$;

-- L'API ne peut plus accepter une invitation sans version lue.
REVOKE ALL ON FUNCTION platform.accept_invitation(bytea, uuid, text) FROM jobly_app;
REVOKE ALL ON FUNCTION platform.accept_invitation(bytea, uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION platform.accept_invitation(bytea, uuid, text, text) TO jobly_app;
