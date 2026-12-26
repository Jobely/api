-- Up Migration
-- Jobly — 047 Demandes sur ses données personnelles.
--
-- Chacun demande la correction d'une information de sa fiche, ou écrit une demande libre. Les RH ou le propriétaire
-- (data_requests.manage) acceptent, ce qui corrige la fiche, ou refusent avec un motif. Une demande ne se modifie pas et ne se
-- supprime pas. L'export de ses données est produit à la demande et n'est pas enregistré.

ALTER TABLE platform.data_request RENAME COLUMN notes TO answer;
ALTER TABLE platform.data_request
  ADD COLUMN employee_id uuid,
  ADD COLUMN field       text,                          -- NULL : demande libre
  ADD COLUMN value       text,                          -- NULL avec un champ : information à effacer
  ADD COLUMN message     text,
  ADD FOREIGN KEY (company_id, employee_id) REFERENCES hr.employee (company_id, id),
  ADD CONSTRAINT data_request_known_field CHECK (field IN ('firstName','lastName','jobTitle','workEmail','workPhone','employeeNumber','hiredOn')),
  ADD CONSTRAINT data_request_text_length CHECK (length(value) BETWEEN 1 AND 254 AND length(message) BETWEEN 1 AND 1000 AND length(answer) BETWEEN 1 AND 500),
  ADD CONSTRAINT data_request_content CHECK (request_type <> 'rectification' OR (employee_id IS NOT NULL
    AND CASE WHEN field IS NULL THEN value IS NULL AND message IS NOT NULL ELSE value IS NOT NULL OR field NOT IN ('firstName','lastName') END)),
  DROP CONSTRAINT data_request_status_check,
  ADD CONSTRAINT data_request_status_check CHECK (status IN ('received','in_progress','fulfilled','rejected','withdrawn')),
  ADD CONSTRAINT data_request_closed CHECK ((closed_at IS NULL) = (status IN ('received','in_progress'))),
  ADD CONSTRAINT data_request_refusal CHECK (status <> 'rejected' OR answer IS NOT NULL);
-- Une seule demande en attente par information.
CREATE UNIQUE INDEX data_request_open_field ON platform.data_request (company_id, employee_id, field) WHERE closed_at IS NULL AND field IS NOT NULL;
CREATE INDEX ON platform.data_request (company_id, received_at);

REVOKE ALL ON platform.data_request FROM jobly_app, jobly_payroll;
GRANT SELECT, INSERT (company_id, subject_user_id, employee_id, request_type, field, value, message),
      UPDATE (status, answer) ON platform.data_request TO jobly_app;

-- Les siennes, ou celles des personnes dont on traite les demandes.
DROP POLICY tenant_isolation ON platform.data_request;
CREATE POLICY own_or_manager ON platform.data_request FOR SELECT
  USING (company_id = app.current_company() AND (subject_user_id = app.current_user_id()
         OR iam.can(app.current_membership_id(), 'data_requests.manage', employee_id)));
CREATE POLICY own_or_manager_answer ON platform.data_request FOR UPDATE
  USING (company_id = app.current_company() AND (subject_user_id = app.current_user_id()
         OR iam.can(app.current_membership_id(), 'data_requests.manage', employee_id)));
CREATE POLICY own_insert ON platform.data_request FOR INSERT
  WITH CHECK (company_id = app.current_company() AND subject_user_id = app.current_user_id()
              AND employee_id = (SELECT e.id FROM hr.employee e WHERE e.membership_id = app.current_membership_id()));

-- Seule sortie d'une demande en attente : retirée par son auteur, ou traitée par quelqu'un d'autre (sauf le propriétaire).
CREATE FUNCTION platform.close_data_request() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS
$$
DECLARE v_me uuid := app.current_membership_id(); v_own boolean := OLD.subject_user_id = app.current_user_id();
BEGIN
  IF OLD.closed_at IS NOT NULL THEN
    RAISE EXCEPTION 'Demande déjà traitée' USING ERRCODE = 'JB070';
  END IF;
  IF NEW.status = 'withdrawn' THEN
    IF v_own IS NOT TRUE THEN RAISE EXCEPTION 'Demande d''une autre personne' USING ERRCODE = 'JB071'; END IF;
  ELSIF v_own IS NOT FALSE AND NOT coalesce(iam.is_owner(v_me), false) THEN
    RAISE EXCEPTION 'Demande à traiter par quelqu''un d''autre' USING ERRCODE = 'JB071';
  ELSIF NOT coalesce(iam.can(v_me, 'data_requests.manage', OLD.employee_id), false) THEN
    RAISE EXCEPTION 'Droit manquant' USING ERRCODE = 'JB046';
  END IF;
  NEW.closed_at := now();
  NEW.handled_by_membership_id := CASE WHEN NEW.status = 'withdrawn' THEN NULL ELSE v_me END;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION platform.close_data_request() FROM PUBLIC;
CREATE TRIGGER close_data_request BEFORE UPDATE OF status ON platform.data_request
  FOR EACH ROW EXECUTE FUNCTION platform.close_data_request();

ALTER TABLE platform.notification
  DROP CONSTRAINT notification_known_kind,
  ADD CONSTRAINT notification_known_kind CHECK (kind IN (
    'hours.to_review','hours.disputed','hours.correction_requested','hours.entered_for_you','hours.changed_for_you',
    'leave.requested','leave.declared','leave.withdrawn','leave.approved','leave.rejected','leave.cancelled','leave.entered_for_you',
    'pay.prepared','pay.validated','pay.payout',
    'team.manager_changed','team.member_assigned','team.role_granted','team.invitation_accepted','team.data_requested','team.data_answered',
    'reminder.hours_missing','reminder.hours_to_review','reminder.leave_to_review','reminder.month_to_close',
    'security.new_login','security.mfa_required','security.mfa_reset'));
