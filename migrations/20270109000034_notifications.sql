-- Up Migration
-- Jobly — 034 Notifications, lot 1 : dans l'application.
--
-- Chacun ne lit que les siennes. Elles ne s'écrivent que par platform.notify (et le déclencheur des invitations), jamais
-- pour l'auteur de l'action. Le contenu se limite à des dates, un mois ou un rôle : ni montant, ni motif, ni raison d'absence.

ALTER TABLE platform.notification
  ADD COLUMN employee_id uuid,                          -- personne dont il est question ; son nom est relu à l'affichage
  ADD COLUMN subject_id  uuid,                          -- déclaration, demande ou versement concerné
  ADD COLUMN group_key   text,                          -- non nul : une seule notification non lue par groupe
  ADD COLUMN occurrences integer NOT NULL DEFAULT 1 CHECK (occurrences > 0),
  ADD FOREIGN KEY (company_id, employee_id) REFERENCES hr.employee(company_id, id),
  ADD CONSTRAINT notification_known_kind CHECK (kind IN (
    'hours.to_review','hours.disputed','hours.correction_requested','hours.entered_for_you','hours.changed_for_you',
    'leave.requested','leave.declared','leave.withdrawn','leave.approved','leave.rejected','leave.cancelled','leave.entered_for_you',
    'pay.prepared','pay.validated','pay.payout',
    'team.manager_changed','team.member_assigned','team.role_granted','team.invitation_accepted')),
  ADD CONSTRAINT notification_payload_keys CHECK (payload - ARRAY['date','month','start','end','roles'] = '{}'::jsonb);

CREATE UNIQUE INDEX notification_group_key ON platform.notification (membership_id, kind, group_key) WHERE read_at IS NULL AND group_key IS NOT NULL;
CREATE INDEX notification_unread ON platform.notification (membership_id) WHERE read_at IS NULL;
CREATE INDEX notification_subject ON platform.notification (company_id, subject_id) WHERE subject_id IS NOT NULL;
CREATE INDEX notification_age ON platform.notification (created_at);

DROP POLICY tenant_isolation ON platform.notification;
CREATE POLICY own_notifications ON platform.notification
  USING (company_id = app.current_company() AND membership_id = app.current_membership_id())
  WITH CHECK (company_id = app.current_company() AND membership_id = app.current_membership_id());
REVOKE ALL ON platform.notification FROM jobly_app, jobly_payroll;
GRANT SELECT, UPDATE (read_at) ON platform.notification TO jobly_app;

-- Écriture commune ; non accordée : seules les fonctions ci-dessous l'appellent.
CREATE FUNCTION platform.add_notifications(p_company uuid, p_actor uuid, p_to uuid[], p_kind text,
  p_employee uuid, p_subject uuid, p_payload jsonb, p_group text) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public AS
$$
  INSERT INTO platform.notification AS n (company_id, membership_id, kind, employee_id, subject_id, payload, group_key)
  SELECT m.company_id, m.id, p_kind, p_employee, p_subject, p_payload, p_group
  FROM platform.membership m
  WHERE m.company_id = p_company AND m.id = ANY (p_to) AND m.status = 'active' AND m.id IS DISTINCT FROM p_actor
  ORDER BY m.id -- même ordre pour tous : pas d'interblocage entre deux groupes
  ON CONFLICT (membership_id, kind, group_key) WHERE read_at IS NULL AND group_key IS NOT NULL
  DO UPDATE SET created_at = now(), occurrences = n.occurrences + 1, payload = excluded.payload, subject_id = excluded.subject_id,
                employee_id = CASE WHEN n.employee_id = excluded.employee_id THEN n.employee_id END;
$$;
REVOKE ALL ON FUNCTION platform.add_notifications(uuid, uuid, uuid[], text, uuid, uuid, jsonb, text) FROM PUBLIC;

-- Prévient ces personnes, dans l'entreprise du contexte, sauf l'auteur de l'action.
CREATE FUNCTION platform.notify(p_to uuid[], p_kind text, p_employee uuid, p_subject uuid, p_payload jsonb, p_group text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS
$$
BEGIN
  IF app.current_company() IS NULL OR app.current_membership_id() IS NULL THEN
    RAISE EXCEPTION 'Notification hors contexte' USING ERRCODE = '42501';
  END IF;
  PERFORM platform.add_notifications(app.current_company(), app.current_membership_id(), p_to, p_kind, p_employee, p_subject, p_payload, p_group);
END $$;

-- Qui doit traiter la demande d'un collaborateur : son responsable direct, sinon tous ceux qui en ont le droit.
-- Ni l'intéressé, ni l'auteur de l'action (celui qui saisit pour un autre ne valide pas sa propre saisie).
CREATE FUNCTION platform.reviewers_of(p_employee uuid, p_permission text) RETURNS uuid[]
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS
$$
DECLARE v_company uuid := app.current_company(); v_actor uuid := app.current_membership_id(); v_self uuid; v_manager uuid;
BEGIN
  SELECT e.membership_id INTO v_self FROM hr.employee e WHERE e.company_id = v_company AND e.id = p_employee;
  IF NOT FOUND THEN RETURN '{}'; END IF;
  SELECT m.id INTO v_manager
  FROM org.reporting_line l
  JOIN hr.employee b ON b.id = l.manager_employee_id AND b.company_id = l.company_id
  JOIN platform.membership m ON m.id = b.membership_id AND m.company_id = l.company_id AND m.status = 'active'
  WHERE l.company_id = v_company AND l.employee_id = p_employee AND l.valid_during @> current_date
    AND m.id IS DISTINCT FROM v_actor AND iam.can(m.id, p_permission, p_employee);
  IF v_manager IS NOT NULL THEN RETURN ARRAY[v_manager]; END IF;
  RETURN ARRAY(SELECT m.id FROM platform.membership m
               WHERE m.company_id = v_company AND m.status = 'active' AND m.id IS DISTINCT FROM v_self AND m.id IS DISTINCT FROM v_actor
                 AND iam.can(m.id, p_permission, p_employee));
END $$;

-- Ceux qui ont ce droit sur toute l'entreprise.
CREATE FUNCTION platform.holders_of(p_permission text) RETURNS uuid[]
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS
$$
  SELECT ARRAY(SELECT m.id FROM platform.membership m
               WHERE m.company_id = app.current_company() AND m.status = 'active' AND iam.can_company(m.id, p_permission));
$$;

-- Demande traitée : plus rien à faire pour les autres personnes prévenues.
CREATE FUNCTION platform.settle_notifications(p_kind text, p_subject uuid) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public AS
$$
  UPDATE platform.notification SET read_at = now()
  WHERE company_id = app.current_company() AND kind = p_kind AND subject_id = p_subject AND read_at IS NULL;
$$;

-- Versement annulé : la personne ne le voit plus, sa notification non plus.
CREATE FUNCTION platform.drop_notifications(p_kind text, p_subject uuid) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public AS
$$
  DELETE FROM platform.notification WHERE company_id = app.current_company() AND kind = p_kind AND subject_id = p_subject;
$$;

-- Lues : 90 jours ; les autres : un an. L'historique officiel reste dans chaque module.
CREATE FUNCTION platform.purge_notifications() RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS
$$
DECLARE v_count integer;
BEGIN
  DELETE FROM platform.notification
  WHERE created_at < now() - interval '1 year' OR (created_at < now() - interval '90 days' AND read_at < now() - interval '90 days');
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END $$;

-- Invitation acceptée : l'application n'a alors ni entreprise ni utilisateur courant, d'où un déclencheur.
CREATE FUNCTION platform.notify_invitation_accepted() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS
$$
BEGIN
  PERFORM platform.add_notifications(NEW.company_id, (SELECT e.membership_id FROM hr.employee e WHERE e.id = NEW.employee_id),
    ARRAY(SELECT m.id FROM platform.membership m
          WHERE m.company_id = NEW.company_id AND m.status = 'active' AND iam.can_company(m.id, 'employees.create')),
    'team.invitation_accepted', NEW.employee_id, NULL, '{}', NULL);
  RETURN NULL;
END $$;
CREATE TRIGGER invitation_accepted AFTER UPDATE OF accepted_at ON platform.invitation
  FOR EACH ROW WHEN (OLD.accepted_at IS NULL AND NEW.accepted_at IS NOT NULL) EXECUTE FUNCTION platform.notify_invitation_accepted();

REVOKE ALL ON FUNCTION platform.notify(uuid[], text, uuid, uuid, jsonb, text), platform.reviewers_of(uuid, text), platform.holders_of(text),
  platform.settle_notifications(text, uuid), platform.drop_notifications(text, uuid), platform.purge_notifications(),
  platform.notify_invitation_accepted() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION platform.notify(uuid[], text, uuid, uuid, jsonb, text), platform.reviewers_of(uuid, text), platform.holders_of(text),
  platform.settle_notifications(text, uuid), platform.drop_notifications(text, uuid) TO jobly_app;
GRANT USAGE ON SCHEMA platform TO jobly_scheduler;
GRANT EXECUTE ON FUNCTION platform.purge_notifications() TO jobly_scheduler;
