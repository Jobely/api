-- Up Migration
-- =====================================================================
-- Jobly — 011 Row-Level Security, privilèges, triggers updated_at
-- Verrou n°2 de l'isolation multi-entreprises (le verrou n°1 est le filtre
-- applicatif). La RLS protège contre les OUBLIS de filtre côté application ;
-- elle ne remplace ni les requêtes paramétrées ni le moindre privilège.
-- =====================================================================

-- ---------------------------------------------------------------------
-- RLS automatique : toute table portant company_id (hors exceptions).
-- ---------------------------------------------------------------------
DO $$
DECLARE r record;
BEGIN
  FOR r IN
    SELECT n.nspname AS sch, c.relname AS tbl
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'company_id' AND NOT a.attisdropped
    WHERE c.relkind = 'r'
      AND n.nspname IN ('platform','hr','org','iam','worktime','absence','payroll','billing','audit')
      AND (n.nspname || '.' || c.relname) NOT IN
          ('iam.role','platform.membership','platform.device_session','audit.audit_log')
  LOOP
    EXECUTE format('ALTER TABLE %I.%I ENABLE ROW LEVEL SECURITY', r.sch, r.tbl);
    EXECUTE format('ALTER TABLE %I.%I FORCE ROW LEVEL SECURITY', r.sch, r.tbl);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I.%I
         USING (company_id = app.current_company())
         WITH CHECK (company_id = app.current_company())', r.sch, r.tbl);
  END LOOP;
END $$;

-- ---------------------------------------------------------------------
-- Politiques spécifiques
-- ---------------------------------------------------------------------
ALTER TABLE platform.company ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform.company FORCE ROW LEVEL SECURITY;
CREATE POLICY company_self ON platform.company
  USING (id = app.current_company()) WITH CHECK (id = app.current_company());

-- Une personne voit ses propres appartenances (choix de l'entreprise à la connexion).
ALTER TABLE platform.membership ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform.membership FORCE ROW LEVEL SECURITY;
CREATE POLICY membership_visible ON platform.membership
  USING (company_id = app.current_company() OR user_id = app.current_user_id())
  WITH CHECK (company_id = app.current_company());

ALTER TABLE platform.device_session ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform.device_session FORCE ROW LEVEL SECURITY;
CREATE POLICY session_owner ON platform.device_session
  USING (user_id = app.current_user_id() OR company_id = app.current_company())
  WITH CHECK (user_id = app.current_user_id());

ALTER TABLE platform.user_account ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform.user_account FORCE ROW LEVEL SECURITY;
CREATE POLICY user_self ON platform.user_account
  USING (id = app.current_user_id() OR app.auth_flow())
  WITH CHECK (id = app.current_user_id() OR app.auth_flow());

ALTER TABLE platform.mfa_factor ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform.mfa_factor FORCE ROW LEVEL SECURITY;
CREATE POLICY mfa_self ON platform.mfa_factor
  USING (user_id = app.current_user_id() OR app.auth_flow())
  WITH CHECK (user_id = app.current_user_id() OR app.auth_flow());

-- Rôles : système (company_id NULL) lisibles par tous, écriture limitée à l'entreprise.
ALTER TABLE iam.role ENABLE ROW LEVEL SECURITY;
ALTER TABLE iam.role FORCE ROW LEVEL SECURITY;
CREATE POLICY role_read ON iam.role FOR SELECT
  USING (company_id IS NULL OR company_id = app.current_company());
CREATE POLICY role_write ON iam.role FOR INSERT
  WITH CHECK (company_id = app.current_company() AND NOT is_system);
CREATE POLICY role_update ON iam.role FOR UPDATE
  USING (company_id = app.current_company())
  WITH CHECK (company_id = app.current_company() AND NOT is_system);
CREATE POLICY role_delete ON iam.role FOR DELETE
  USING (company_id = app.current_company());

ALTER TABLE iam.role_permission ENABLE ROW LEVEL SECURITY;
ALTER TABLE iam.role_permission FORCE ROW LEVEL SECURITY;
CREATE POLICY role_permission_read ON iam.role_permission FOR SELECT
  USING (EXISTS (SELECT 1 FROM iam.role r WHERE r.id = role_id));
CREATE POLICY role_permission_write ON iam.role_permission FOR ALL
  USING (EXISTS (SELECT 1 FROM iam.role r
                 WHERE r.id = role_id AND r.company_id = app.current_company()))
  WITH CHECK (EXISTS (SELECT 1 FROM iam.role r
                      WHERE r.id = role_id AND r.company_id = app.current_company()));

-- Audit : lecture et insertion pour l'entreprise courante ; aucun UPDATE/DELETE.
ALTER TABLE audit.audit_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit.audit_log FORCE ROW LEVEL SECURITY;
CREATE POLICY audit_read ON audit.audit_log FOR SELECT
  USING (company_id = app.current_company());
CREATE POLICY audit_insert ON audit.audit_log FOR INSERT
  WITH CHECK (company_id = app.current_company());

-- ---------------------------------------------------------------------
-- Triggers updated_at
-- ---------------------------------------------------------------------
DO $$
DECLARE r record;
BEGIN
  FOR r IN
    SELECT n.nspname AS sch, c.relname AS tbl
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'updated_at' AND NOT a.attisdropped
    WHERE c.relkind = 'r'
      AND n.nspname IN ('platform','hr','org','iam','worktime','absence','payroll','billing')
  LOOP
    EXECUTE format(
      'CREATE TRIGGER set_updated_at BEFORE UPDATE ON %I.%I
         FOR EACH ROW EXECUTE FUNCTION app.set_updated_at()', r.sch, r.tbl);
  END LOOP;
END $$;

-- ---------------------------------------------------------------------
-- Privilèges (moindre privilège)
-- ---------------------------------------------------------------------
REVOKE ALL ON SCHEMA app, platform, hr, org, iam, worktime, absence, payroll, billing, audit FROM PUBLIC;
GRANT USAGE ON SCHEMA app, platform, hr, org, iam, worktime, absence, billing, audit TO jobly_app;
GRANT USAGE ON SCHEMA app, platform, hr, worktime, audit, billing TO jobly_payroll;
GRANT USAGE ON SCHEMA payroll TO jobly_payroll;
GRANT USAGE ON SCHEMA app, platform, billing TO jobly_platform_admin;

-- API : tout, sauf le module Paie (accessible via SET LOCAL ROLE jobly_payroll).
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA platform, hr, org, iam, worktime, absence TO jobly_app;
GRANT SELECT, INSERT, UPDATE ON ALL TABLES IN SCHEMA billing TO jobly_app;
GRANT SELECT, INSERT ON audit.audit_log TO jobly_app;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA audit TO jobly_app, jobly_payroll;

-- Catalogues et dérogations : lecture seule pour l'API.
REVOKE INSERT, UPDATE ON billing.plan, billing.plan_price, billing.entitlement_definition,
  billing.plan_entitlement, billing.entitlement_override FROM jobly_app;
REVOKE INSERT, UPDATE, DELETE ON iam.permission FROM jobly_app;
-- Pas de suppression physique des dossiers RH (archivage uniquement).
REVOKE DELETE ON hr.employee, hr.employee_private, hr.employment_contract FROM jobly_app;
-- Tables en ajout seul.
REVOKE UPDATE, DELETE ON worktime.time_entry_version, worktime.time_entry_event,
  absence.leave_ledger_entry, billing.subscription_event FROM jobly_app;

-- Module Paie : ses tables + lectures strictement nécessaires.
GRANT SELECT, INSERT, UPDATE ON ALL TABLES IN SCHEMA payroll TO jobly_payroll;
REVOKE UPDATE ON payroll.compensation_arrangement_version, payroll.estimate_snapshot,
  payroll.payment_status_event FROM jobly_payroll;
GRANT SELECT ON hr.employee, worktime.time_entry, platform.company_setting,
  platform.file_object, platform.membership TO jobly_payroll;
GRANT SELECT, INSERT ON audit.audit_log TO jobly_payroll;
GRANT INSERT ON platform.notification TO jobly_payroll;

-- Console d'administration globale (catalogue des formules, dérogations, support).
GRANT SELECT, INSERT, UPDATE ON billing.plan, billing.plan_price, billing.entitlement_definition,
  billing.plan_entitlement, billing.entitlement_override TO jobly_platform_admin;
GRANT SELECT ON platform.company, billing.subscription TO jobly_platform_admin;
