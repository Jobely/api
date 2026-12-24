-- Up Migration
-- =====================================================================
-- Jobly — 012 Données de référence et création d'entreprise
-- Les rôles système et la matrice de permissions ci-dessous sont des
-- PROPOSITIONS à valider (décision 3 du dossier d'architecture).
-- Les formules/limites sont ILLUSTRATIVES (décision 6) : à remplacer par la
-- configuration commerciale réelle via la console d'administration.
-- =====================================================================

-- ---------------------------------------------------------------------
-- Catalogue des permissions
-- ---------------------------------------------------------------------
INSERT INTO iam.permission (code, module, sensitivity, entitlement_key, description) VALUES
 ('employees.view','employees','normal',NULL,'Consulter les fiches collaborateurs (sans données privées ni rémunération)'),
 ('employees.private.view','employees','sensitive',NULL,'Consulter les données personnelles sensibles'),
 ('employees.create','employees','normal',NULL,'Créer ou inviter un collaborateur'),
 ('employees.update','employees','normal',NULL,'Modifier une fiche collaborateur'),
 ('employees.archive','employees','sensitive',NULL,'Archiver un collaborateur'),
 ('employees.documents.manage','employees','sensitive',NULL,'Gérer les documents du dossier collaborateur'),
 ('organization.view','organization','normal',NULL,'Consulter l''organigramme'),
 ('organization.manage','organization','normal',NULL,'Gérer établissements, départements, équipes et hiérarchie'),
 ('projects.manage','worktime','normal',NULL,'Gérer les projets et activités'),
 ('attendance.view','worktime','normal','module.time','Consulter les déclarations d''heures'),
 ('attendance.submit','worktime','normal','module.time','Déclarer ses heures'),
 ('attendance.review','worktime','normal','module.time','Examiner les déclarations d''une équipe'),
 ('attendance.contest','worktime','normal','module.time','Contester une déclaration / demander une correction'),
 ('attendance.approve','worktime','normal','module.time','Confirmer une déclaration'),
 ('attendance.close_period','worktime','sensitive','module.time','Clôturer une période de saisie'),
 ('attendance.reopen_period','worktime','sensitive','module.time','Rouvrir une période clôturée'),
 ('schedules.view','worktime','normal','module.schedules','Consulter les plannings'),
 ('schedules.manage','worktime','normal','module.schedules','Gérer les plannings'),
 ('leave.view','absence','normal','module.leave','Consulter les congés'),
 ('leave.request','absence','normal','module.leave','Demander un congé'),
 ('leave.review','absence','normal','module.leave','Valider ou refuser un congé'),
 ('leave.manage_types','absence','normal','module.leave','Configurer types de congés et règles'),
 ('leave.adjust_balance','absence','sensitive','module.leave','Ajuster un solde de congés'),
 ('compensation.configure','payroll','critical','module.payroll','Configurer les modes et paramètres de rémunération'),
 ('payroll.estimate.view','payroll','critical','module.payroll','Consulter les estimations de rémunération'),
 ('payroll.validate','payroll','critical','module.payroll','Valider le montant définitif'),
 ('payroll.export','payroll','critical','module.payroll','Exporter des données de rémunération'),
 ('payments.track.view','payroll','critical','module.payroll','Consulter l''état des paiements'),
 ('payments.track.update','payroll','critical','module.payroll','Mettre à jour l''état des paiements'),
 ('reports.view','reporting','normal','module.reports','Consulter les rapports'),
 ('reports.export','reporting','sensitive','module.reports','Exporter des rapports'),
 ('roles.manage','iam','critical',NULL,'Créer et modifier des rôles personnalisés'),
 ('roles.assign','iam','critical',NULL,'Attribuer des rôles et permissions'),
 ('subscriptions.view','billing','normal',NULL,'Consulter l''abonnement et les factures'),
 ('subscriptions.manage','billing','critical',NULL,'Changer de formule, annuler, gérer le paiement'),
 ('audit.view','audit','sensitive',NULL,'Consulter le journal d''audit'),
 ('company.settings.manage','platform','sensitive',NULL,'Modifier les paramètres de l''entreprise'),
 ('data_requests.manage','platform','sensitive',NULL,'Traiter les demandes RGPD'),
 ('ai.use','ai','normal','module.ai','Utiliser l''assistant IA');

-- ---------------------------------------------------------------------
-- Rôles système
-- ---------------------------------------------------------------------
INSERT INTO iam.role (company_id, code, name, description, is_system) VALUES
 (NULL,'company_owner','Company Owner','Propriétaire de l''entreprise',true),
 (NULL,'company_admin','Company Administrator','Administration générale (sans accès à la rémunération)',true),
 (NULL,'hr_manager','HR Manager','Responsable des ressources humaines',true),
 (NULL,'payroll_manager','Payroll Manager','Préparation et suivi de la rémunération',true),
 (NULL,'finance_manager','Finance Manager','Validation du montant définitif et abonnement',true),
 (NULL,'department_manager','Department Manager','Responsable de département (périmètre = attribution)',true),
 (NULL,'team_leader','Team Leader','Chef d''équipe (subordonnés directs)',true),
 (NULL,'employee','Employee','Collaborateur (ses propres données)',true);

CREATE TEMP TABLE _rp (role_code text, perm text, rule text) ON COMMIT DROP;

-- Propriétaire : tout, sauf les actions strictement personnelles.
INSERT INTO _rp SELECT 'company_owner', code, 'assignment' FROM iam.permission
 WHERE code NOT IN ('attendance.submit','leave.request');

INSERT INTO _rp VALUES
 ('employee','employees.view','self'),('employee','attendance.submit','self'),
 ('employee','attendance.view','self'),('employee','leave.request','self'),
 ('employee','leave.view','self'),('employee','schedules.view','self'),
 ('employee','organization.view','assignment'),

 ('team_leader','attendance.view','direct_reports'),('team_leader','attendance.review','direct_reports'),
 ('team_leader','attendance.contest','direct_reports'),('team_leader','attendance.approve','direct_reports'),
 ('team_leader','leave.view','direct_reports'),('team_leader','leave.review','direct_reports'),
 ('team_leader','employees.view','assignment'),('team_leader','schedules.view','assignment'),
 ('team_leader','schedules.manage','assignment'),('team_leader','organization.view','assignment'),

 ('department_manager','attendance.view','assignment'),('department_manager','attendance.review','assignment'),
 ('department_manager','attendance.contest','assignment'),('department_manager','attendance.approve','assignment'),
 ('department_manager','leave.view','assignment'),('department_manager','leave.review','assignment'),
 ('department_manager','employees.view','assignment'),('department_manager','schedules.view','assignment'),
 ('department_manager','schedules.manage','assignment'),('department_manager','organization.view','assignment'),
 ('department_manager','reports.view','assignment'),

 ('company_admin','employees.view','assignment'),('company_admin','employees.create','assignment'),
 ('company_admin','employees.update','assignment'),('company_admin','employees.archive','assignment'),
 ('company_admin','organization.view','assignment'),('company_admin','organization.manage','assignment'),
 ('company_admin','projects.manage','assignment'),('company_admin','attendance.view','assignment'),
 ('company_admin','schedules.view','assignment'),('company_admin','schedules.manage','assignment'),
 ('company_admin','leave.view','assignment'),('company_admin','roles.manage','assignment'),
 ('company_admin','roles.assign','assignment'),('company_admin','company.settings.manage','assignment'),
 ('company_admin','audit.view','assignment'),('company_admin','subscriptions.view','assignment'),
 ('company_admin','reports.view','assignment'),('company_admin','ai.use','assignment'),

 ('hr_manager','employees.view','assignment'),('hr_manager','employees.private.view','assignment'),
 ('hr_manager','employees.create','assignment'),('hr_manager','employees.update','assignment'),
 ('hr_manager','employees.archive','assignment'),('hr_manager','employees.documents.manage','assignment'),
 ('hr_manager','organization.view','assignment'),('hr_manager','organization.manage','assignment'),
 ('hr_manager','projects.manage','assignment'),('hr_manager','attendance.view','assignment'),
 ('hr_manager','attendance.review','assignment'),('hr_manager','attendance.contest','assignment'),
 ('hr_manager','attendance.approve','assignment'),('hr_manager','attendance.close_period','assignment'),
 ('hr_manager','attendance.reopen_period','assignment'),('hr_manager','schedules.view','assignment'),
 ('hr_manager','schedules.manage','assignment'),('hr_manager','leave.view','assignment'),
 ('hr_manager','leave.review','assignment'),('hr_manager','leave.manage_types','assignment'),
 ('hr_manager','leave.adjust_balance','assignment'),('hr_manager','reports.view','assignment'),
 ('hr_manager','reports.export','assignment'),('hr_manager','data_requests.manage','assignment'),
 ('hr_manager','ai.use','assignment'),

 ('payroll_manager','employees.view','assignment'),('payroll_manager','attendance.view','assignment'),
 ('payroll_manager','compensation.configure','assignment'),('payroll_manager','payroll.estimate.view','assignment'),
 ('payroll_manager','payments.track.view','assignment'),('payroll_manager','payments.track.update','assignment'),
 ('payroll_manager','payroll.export','assignment'),('payroll_manager','reports.view','assignment'),

 ('finance_manager','employees.view','assignment'),('finance_manager','compensation.configure','assignment'),
 ('finance_manager','payroll.estimate.view','assignment'),('finance_manager','payroll.validate','assignment'),
 ('finance_manager','payments.track.view','assignment'),('finance_manager','payments.track.update','assignment'),
 ('finance_manager','payroll.export','assignment'),('finance_manager','subscriptions.view','assignment'),
 ('finance_manager','subscriptions.manage','assignment'),('finance_manager','reports.view','assignment'),
 ('finance_manager','reports.export','assignment');

INSERT INTO iam.role_permission (role_id, permission_code, scope_rule)
SELECT r.id, x.perm, x.rule
FROM _rp x JOIN iam.role r ON r.code = x.role_code AND r.is_system;

-- ---------------------------------------------------------------------
-- Droits d'abonnement et formules ILLUSTRATIVES
-- ---------------------------------------------------------------------
INSERT INTO billing.entitlement_definition (key, description, value_type, default_value) VALUES
 ('max_employees','Nombre maximal de collaborateurs non archivés (null = illimité)','integer','3'::jsonb),
 ('module.time','Module temps de travail','boolean','true'::jsonb),
 ('module.leave','Module congés','boolean','true'::jsonb),
 ('module.schedules','Module plannings','boolean','true'::jsonb),
 ('module.reports','Module rapports','boolean','false'::jsonb),
 ('module.payroll','Module rémunération et suivi des paiements','boolean','false'::jsonb),
 ('module.ai','Assistant IA','boolean','false'::jsonb),
 ('export.enabled','Export des données','boolean','true'::jsonb);

INSERT INTO billing.plan (code, name, sort_order) VALUES
 ('starter','Starter',10),('business','Business',20),
 ('professional','Professional',30),('enterprise','Enterprise',40);

INSERT INTO billing.plan_entitlement (plan_id, key, value)
SELECT p.id, v.key, v.value FROM billing.plan p
JOIN (VALUES
 ('starter','max_employees','10'::jsonb),
 ('business','max_employees','50'::jsonb),('business','module.reports','true'::jsonb),
 ('professional','max_employees','250'::jsonb),('professional','module.reports','true'::jsonb),
 ('professional','module.payroll','true'::jsonb),('professional','module.ai','true'::jsonb),
 ('enterprise','max_employees','null'::jsonb),('enterprise','module.reports','true'::jsonb),
 ('enterprise','module.payroll','true'::jsonb),('enterprise','module.ai','true'::jsonb)
) AS v(plan_code, key, value) ON v.plan_code = p.code;

-- ---------------------------------------------------------------------
-- Création d'une entreprise (inscription) : une seule transaction atomique.
-- ---------------------------------------------------------------------
CREATE FUNCTION platform.provision_company(
  p_legal_name text, p_display_name text, p_country char(2), p_currency char(3),
  p_timezone text, p_owner_email citext, p_owner_password_hash text,
  p_owner_first_name text, p_owner_last_name text,
  p_plan_code text DEFAULT 'starter', p_trial_days integer DEFAULT 14)
RETURNS TABLE (o_company_id uuid, o_user_id uuid, o_membership_id uuid, o_employee_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS
$$
DECLARE
  v_company uuid; v_user uuid; v_member uuid; v_emp uuid; v_plan uuid; v_est uuid;
  v_prev_company text := COALESCE(current_setting('app.current_company', true), '');
  v_prev_member  text := COALESCE(current_setting('app.current_membership', true), '');
BEGIN
  SELECT id INTO v_plan FROM billing.plan WHERE code = p_plan_code AND is_active;
  IF v_plan IS NULL THEN RAISE EXCEPTION 'Formule inconnue : %', p_plan_code; END IF;

  PERFORM set_config('app.auth_flow', 'on', true);
  INSERT INTO platform.user_account (email, password_hash, status)
  VALUES (p_owner_email, p_owner_password_hash, 'active')
  ON CONFLICT (email) DO NOTHING;
  SELECT id INTO v_user FROM platform.user_account WHERE email = p_owner_email;
  PERFORM set_config('app.auth_flow', 'off', true);

  INSERT INTO platform.company (legal_name, display_name, country_code, default_timezone, default_currency)
  VALUES (p_legal_name, p_display_name, p_country, p_timezone, p_currency)
  RETURNING id INTO v_company;
  PERFORM set_config('app.current_company', v_company::text, true);

  INSERT INTO platform.company_setting (company_id, key, value) VALUES
    (v_company, 'payroll.four_eyes', 'false'::jsonb),
    (v_company, 'payroll.employee_can_view_estimate', 'false'::jsonb);

  INSERT INTO platform.establishment (company_id, name, country_code, timezone)
  VALUES (v_company, 'Siège', p_country, p_timezone) RETURNING id INTO v_est;

  INSERT INTO billing.subscription
    (company_id, plan_id, billing_interval, status, trial_ends_at,
     current_period_start, current_period_end)
  VALUES (v_company, v_plan, 'month', 'trialing', now() + make_interval(days => p_trial_days),
          now(), now() + make_interval(days => p_trial_days));

  INSERT INTO platform.membership (company_id, user_id, status, activated_at)
  VALUES (v_company, v_user, 'active', now()) RETURNING id INTO v_member;
  PERFORM set_config('app.current_membership', v_member::text, true);

  INSERT INTO hr.employee (company_id, membership_id, establishment_id, first_name, last_name,
                           work_email, status, hired_on, created_by_membership_id)
  VALUES (v_company, v_member, v_est, p_owner_first_name, p_owner_last_name,
          p_owner_email, 'active', current_date, v_member)
  RETURNING id INTO v_emp;

  INSERT INTO iam.role_assignment (company_id, membership_id, role_id, scope_type, granted_by_membership_id)
  SELECT v_company, v_member, r.id, 'company', v_member
  FROM iam.role r WHERE r.is_system AND r.code IN ('company_owner','employee');

  PERFORM payroll.seed_status_definitions(v_company);

  INSERT INTO audit.audit_log (company_id, actor_user_id, actor_membership_id, action,
                               resource_type, resource_id)
  VALUES (v_company, v_user, v_member, 'company.provisioned', 'company', v_company);

  -- Ne laisse aucun contexte de tenant derrière soi dans la transaction appelante.
  PERFORM set_config('app.current_company', v_prev_company, true);
  PERFORM set_config('app.current_membership', v_prev_member, true);

  RETURN QUERY SELECT v_company, v_user, v_member, v_emp;
END $$;

REVOKE ALL ON FUNCTION platform.provision_company FROM PUBLIC;
GRANT EXECUTE ON FUNCTION platform.provision_company TO jobly_app;
