-- 0010_custom_workflows: unlimited custom, multi-step workflows per business (alongside the nine
-- prebuilt rules in `workflows`, which are unchanged).
--
--   custom_workflows                 definition: trigger, enrollment audience, goal, settings and the
--                                    step graph (jsonb, validated by src/custom-workflows/graph.ts).
--   custom_workflow_enrollments      one person going through one workflow. At most one ACTIVE
--                                    enrollment per workflow and contact (partial unique index).
--   custom_workflow_step_runs        what happened at each step, for history and per-step stats.
--                                    UNIQUE (enrollment_id, step_id, iteration) is the idempotency key:
--                                    a step's side effects are written in the same transaction as its
--                                    run row, so a crash or retry can never run a step twice.
--   custom_workflow_segment_members  audience-trigger membership, so "new matches" and re-enrollment
--                                    are detected exactly (not-matching -> matching transitions).
--   custom_workflow_events           queue of CRM events (genuine click, reply, lead, tag, form) that
--                                    event-triggered workflows consume. Filled by triggers on the
--                                    tables crm.ts already writes, so detection is never duplicated.
--   workflow_tasks                   follow-up tasks for lead owners created by workflows.
--
-- Emails a workflow sends are ordinary `messages` rows (kind 'workflow') and go through the same
-- dispatcher and pre-send eligibility check as campaigns. Follows the 0001 isolation model.

-- ───────────────────────── workflows ─────────────────────────
CREATE TABLE custom_workflows (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id  uuid NOT NULL REFERENCES organizations(id),
  name             text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  description      text NOT NULL DEFAULT '' CHECK (length(description) <= 1000),
  -- Free label to group workflows, e.g. "Pharmacy" or "Global".
  folder           text CHECK (folder IS NULL OR length(folder) BETWEEN 1 AND 60),
  status           text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'active', 'paused', 'archived')),
  trigger          jsonb NOT NULL DEFAULT '{"type":"manual"}'::jsonb CHECK (jsonb_typeof(trigger) = 'object'),
  audience         jsonb NOT NULL DEFAULT '{"conditions":[]}'::jsonb CHECK (jsonb_typeof(audience) = 'object'),
  goal             jsonb NOT NULL DEFAULT '{"kind":"none"}'::jsonb CHECK (jsonb_typeof(goal) = 'object'),
  settings         jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(settings) = 'object'),
  steps            jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(steps) = 'array'),
  -- Unpublished edits of an active or paused workflow (autosaved by the builder). NULL = none.
  -- Draft workflows are edited in place. Publishing copies this into the columns above.
  pending          jsonb CHECK (pending IS NULL OR jsonb_typeof(pending) = 'object'),
  version          int NOT NULL DEFAULT 1,
  template_key     text,
  created_by       uuid REFERENCES users(id),
  updated_by       uuid REFERENCES users(id),
  activated_at     timestamptz,
  paused_at        timestamptz,
  archived_at      timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, id)
);
CREATE INDEX custom_workflows_org_idx ON custom_workflows (organization_id, status, updated_at DESC);
CREATE TRIGGER custom_workflows_updated_at BEFORE UPDATE ON custom_workflows FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ───────────────────────── enrollments ─────────────────────────
CREATE TABLE custom_workflow_enrollments (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL,
  workflow_id       uuid NOT NULL,
  contact_id        uuid NOT NULL,
  status            text NOT NULL DEFAULT 'active'
                    CHECK (status IN ('active', 'completed', 'goal_met', 'exited', 'failed')),
  -- Step to run next. NULL while active = the end was reached (completed on the next run).
  current_step_id   text,
  -- Incremented by every "go to" so revisited steps get a new idempotency key.
  iteration         int NOT NULL DEFAULT 0,
  next_run_at       timestamptz NOT NULL DEFAULT now(),
  source            text NOT NULL CHECK (source IN ('segment', 'event', 'manual', 'workflow')),
  source_detail     jsonb NOT NULL DEFAULT '{}'::jsonb,
  workflow_version  int NOT NULL DEFAULT 1,
  enrolled_by       uuid REFERENCES users(id),
  enrolled_at       timestamptz NOT NULL DEFAULT now(),
  last_step_at      timestamptz,
  finished_at       timestamptz,
  exit_reason       text,
  last_error        text,
  UNIQUE (organization_id, id),
  FOREIGN KEY (organization_id, workflow_id) REFERENCES custom_workflows (organization_id, id),
  FOREIGN KEY (organization_id, contact_id) REFERENCES contacts (organization_id, id)
);
CREATE UNIQUE INDEX custom_wf_enrollments_active_uq ON custom_workflow_enrollments (workflow_id, contact_id) WHERE status = 'active';
CREATE INDEX custom_wf_enrollments_due_idx ON custom_workflow_enrollments (organization_id, next_run_at) WHERE status = 'active';
CREATE INDEX custom_wf_enrollments_wf_idx ON custom_workflow_enrollments (organization_id, workflow_id, enrolled_at DESC);
CREATE INDEX custom_wf_enrollments_contact_idx ON custom_workflow_enrollments (organization_id, contact_id);

-- ───────────────────────── step runs ─────────────────────────
CREATE TABLE custom_workflow_step_runs (
  id               bigserial PRIMARY KEY,
  organization_id  uuid NOT NULL,
  workflow_id      uuid NOT NULL,
  enrollment_id    uuid NOT NULL,
  step_id          text NOT NULL CHECK (length(step_id) BETWEEN 1 AND 40),
  step_type        text NOT NULL,
  iteration        int NOT NULL DEFAULT 0,
  status           text NOT NULL CHECK (status IN ('waiting', 'done', 'skipped', 'failed')),
  -- Branch path taken ('yes' / 'no'), or a short result ("email queued", "no owner available").
  outcome          text,
  detail           jsonb NOT NULL DEFAULT '{}'::jsonb,
  message_id       uuid,
  wait_until       timestamptz,
  started_at       timestamptz NOT NULL DEFAULT now(),
  finished_at      timestamptz,
  UNIQUE (enrollment_id, step_id, iteration),
  FOREIGN KEY (organization_id, enrollment_id) REFERENCES custom_workflow_enrollments (organization_id, id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id, workflow_id) REFERENCES custom_workflows (organization_id, id)
);
CREATE INDEX custom_wf_runs_wf_step_idx ON custom_workflow_step_runs (organization_id, workflow_id, step_id);
CREATE INDEX custom_wf_runs_wf_time_idx ON custom_workflow_step_runs (organization_id, workflow_id, started_at DESC);

-- ───────────────────────── audience membership ─────────────────────────
CREATE TABLE custom_workflow_segment_members (
  organization_id  uuid NOT NULL,
  workflow_id      uuid NOT NULL,
  contact_id       uuid NOT NULL,
  matched          boolean NOT NULL DEFAULT true,
  changed_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workflow_id, contact_id),
  FOREIGN KEY (organization_id, workflow_id) REFERENCES custom_workflows (organization_id, id),
  FOREIGN KEY (organization_id, contact_id) REFERENCES contacts (organization_id, id)
);
CREATE INDEX custom_wf_members_matched_idx ON custom_workflow_segment_members (organization_id, workflow_id) WHERE matched;

-- ───────────────────────── event queue ─────────────────────────
CREATE TABLE custom_workflow_events (
  id               bigserial PRIMARY KEY,
  organization_id  uuid NOT NULL,
  contact_id       uuid NOT NULL,
  type             text NOT NULL CHECK (type IN ('genuine_click', 'reply', 'became_lead', 'lead_status_changed', 'tag_added', 'form_submitted')),
  detail           jsonb NOT NULL DEFAULT '{}'::jsonb,
  at               timestamptz NOT NULL DEFAULT now(),
  processed_at     timestamptz,
  FOREIGN KEY (organization_id, contact_id) REFERENCES contacts (organization_id, id)
);
CREATE INDEX custom_wf_events_pending_idx ON custom_workflow_events (organization_id, id) WHERE processed_at IS NULL;

-- ───────────────────────── tasks ─────────────────────────
CREATE TABLE workflow_tasks (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id  uuid NOT NULL,
  contact_id       uuid NOT NULL,
  lead_id          uuid,
  owner_id         uuid,
  workflow_id      uuid,
  enrollment_id    uuid,
  title            text NOT NULL CHECK (length(title) BETWEEN 1 AND 300),
  due_at           timestamptz NOT NULL,
  status           text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'done')),
  done_at          timestamptz,
  done_by          uuid REFERENCES users(id),
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, id),
  FOREIGN KEY (organization_id, contact_id) REFERENCES contacts (organization_id, id),
  FOREIGN KEY (organization_id, lead_id) REFERENCES leads (organization_id, id) ON DELETE SET NULL (lead_id),
  FOREIGN KEY (organization_id, owner_id) REFERENCES lead_owners (organization_id, id),
  FOREIGN KEY (organization_id, workflow_id) REFERENCES custom_workflows (organization_id, id)
);
CREATE INDEX workflow_tasks_contact_idx ON workflow_tasks (organization_id, contact_id, status);
CREATE INDEX workflow_tasks_open_idx ON workflow_tasks (organization_id, due_at) WHERE status = 'open';

-- ───────────────────────── messages & links ─────────────────────────
ALTER TABLE messages DROP CONSTRAINT IF EXISTS messages_kind_check;
ALTER TABLE messages ADD CONSTRAINT messages_kind_check CHECK (kind IN ('campaign', 'followup', 'workflow'));
ALTER TABLE messages
  ADD COLUMN custom_workflow_id uuid,
  ADD COLUMN wf_enrollment_id   uuid,
  ADD COLUMN wf_step_id         text,
  -- Workflow emails: either an existing template, or a subject + plain-text body written in the step
  -- (wf_subject + followup_text). Placeholders are filled in at send time like campaigns.
  ADD COLUMN template_id        uuid,
  ADD COLUMN wf_subject         text,
  ADD FOREIGN KEY (organization_id, custom_workflow_id) REFERENCES custom_workflows (organization_id, id),
  ADD FOREIGN KEY (organization_id, wf_enrollment_id) REFERENCES custom_workflow_enrollments (organization_id, id),
  ADD FOREIGN KEY (organization_id, template_id) REFERENCES templates (organization_id, id);
CREATE INDEX messages_wf_enrollment_idx ON messages (organization_id, wf_enrollment_id) WHERE wf_enrollment_id IS NOT NULL;
CREATE INDEX messages_custom_wf_idx ON messages (organization_id, custom_workflow_id, wf_step_id) WHERE custom_workflow_id IS NOT NULL;

-- Tracked links of workflow emails belong to the workflow (and step) instead of a campaign.
ALTER TABLE links ALTER COLUMN campaign_id DROP NOT NULL;
ALTER TABLE links
  ADD COLUMN custom_workflow_id uuid,
  ADD COLUMN wf_step_id         text,
  ADD FOREIGN KEY (organization_id, custom_workflow_id) REFERENCES custom_workflows (organization_id, id),
  ADD CONSTRAINT links_owner_check CHECK (campaign_id IS NOT NULL OR custom_workflow_id IS NOT NULL);
CREATE INDEX links_custom_wf_idx ON links (organization_id, custom_workflow_id) WHERE custom_workflow_id IS NOT NULL;

-- Workflow "notify owner" and "create task" alerts use the internal notification queue.
ALTER TABLE notifications DROP CONSTRAINT IF EXISTS notifications_kind_check;
ALTER TABLE notifications ADD CONSTRAINT notifications_kind_check
  CHECK (kind IN ('lead_assigned', 'lead_reply', 'lead_reminder', 'inbound_ack', 'deliverability_alert', 'user_invite', 'workflow_alert'));

-- ───────────────────────── event capture ─────────────────────────
-- Only queue events when the business has an active event-triggered workflow (keeps the queue empty otherwise).
CREATE OR REPLACE FUNCTION custom_wf_wants_events(p_org uuid) RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT EXISTS (SELECT 1 FROM custom_workflows
                 WHERE organization_id = p_org AND status = 'active' AND trigger->>'type' = 'event')
$$;

-- Genuine clicks, replies and website enquiries, as recorded (once, deduplicated) by crm.ts.
CREATE OR REPLACE FUNCTION custom_wf_events_from_activity() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v_contact uuid;
  v_campaign uuid;
  v_type text;
BEGIN
  v_type := CASE NEW.kind WHEN 'genuine_click' THEN 'genuine_click' WHEN 'reply' THEN 'reply'
                          WHEN 'inbound_form' THEN 'form_submitted' ELSE NULL END;
  IF v_type IS NULL OR NOT custom_wf_wants_events(NEW.organization_id) THEN RETURN NULL; END IF;
  SELECT contact_id INTO v_contact FROM leads WHERE organization_id = NEW.organization_id AND id = NEW.lead_id;
  IF v_contact IS NULL THEN RETURN NULL; END IF;
  IF NEW.detail ? 'messageId' AND (NEW.detail->>'messageId') ~ '^[0-9a-fA-F-]{36}$' THEN
    SELECT campaign_id INTO v_campaign FROM messages
    WHERE organization_id = NEW.organization_id AND id = (NEW.detail->>'messageId')::uuid;
  END IF;
  INSERT INTO custom_workflow_events (organization_id, contact_id, type, detail, at)
  VALUES (NEW.organization_id, v_contact, v_type,
          jsonb_strip_nulls(jsonb_build_object('campaignId', v_campaign, 'messageId', NEW.detail->>'messageId',
            'formId', NEW.detail->>'formId')), NEW.at);
  RETURN NULL;
END $$;
CREATE TRIGGER custom_wf_events_activity AFTER INSERT ON lead_activities
  FOR EACH ROW EXECUTE FUNCTION custom_wf_events_from_activity();

-- A contact becomes a lead (leaves "warming up"), and lead status changes.
CREATE OR REPLACE FUNCTION custom_wf_events_from_leads() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NOT custom_wf_wants_events(NEW.organization_id) THEN RETURN NULL; END IF;
  IF NEW.status <> 'engaged' AND (TG_OP = 'INSERT' OR OLD.status = 'engaged') THEN
    INSERT INTO custom_workflow_events (organization_id, contact_id, type, detail)
    VALUES (NEW.organization_id, NEW.contact_id, 'became_lead', jsonb_build_object('status', NEW.status));
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.status IS DISTINCT FROM NEW.status THEN
    INSERT INTO custom_workflow_events (organization_id, contact_id, type, detail)
    VALUES (NEW.organization_id, NEW.contact_id, 'lead_status_changed', jsonb_build_object('from', OLD.status, 'to', NEW.status));
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER custom_wf_events_leads AFTER INSERT OR UPDATE OF status ON leads
  FOR EACH ROW EXECUTE FUNCTION custom_wf_events_from_leads();

-- Tags added to a contact (by import, the app, the CRM or another workflow).
CREATE OR REPLACE FUNCTION custom_wf_events_from_tags() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status <> 'active' OR NOT custom_wf_wants_events(NEW.organization_id) THEN RETURN NULL; END IF;
  INSERT INTO custom_workflow_events (organization_id, contact_id, type, detail)
  SELECT NEW.organization_id, NEW.id, 'tag_added', jsonb_build_object('tag', t)
  FROM unnest(NEW.tags) AS t
  WHERE TG_OP = 'INSERT' OR NOT (t = ANY (OLD.tags));
  RETURN NULL;
END $$;
CREATE TRIGGER custom_wf_events_tags AFTER INSERT OR UPDATE OF tags ON contacts
  FOR EACH ROW EXECUTE FUNCTION custom_wf_events_from_tags();

-- Unsubscribe, bounce, complaint, suppression or erasure: leave every workflow at once.
CREATE OR REPLACE FUNCTION custom_wf_exit_inactive_contact() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status <> 'active' AND OLD.status = 'active' THEN
    UPDATE custom_workflow_enrollments
    SET status = 'exited', exit_reason = 'contact ' || NEW.status, finished_at = now()
    WHERE organization_id = NEW.organization_id AND contact_id = NEW.id AND status = 'active';
    UPDATE messages SET status = 'blocked', blocked_reason = 'contact_status: ' || NEW.status
    WHERE organization_id = NEW.organization_id AND contact_id = NEW.id AND kind = 'workflow' AND status = 'queued';
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER custom_wf_exit_contacts AFTER UPDATE OF status ON contacts
  FOR EACH ROW EXECUTE FUNCTION custom_wf_exit_inactive_contact();

-- ───────────────────────── grants & RLS ─────────────────────────
GRANT SELECT, INSERT, UPDATE ON custom_workflows TO signal_app;               -- archived, never deleted
GRANT SELECT, INSERT, UPDATE ON custom_workflow_enrollments TO signal_app;
GRANT SELECT, INSERT, UPDATE ON custom_workflow_step_runs TO signal_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON custom_workflow_segment_members, custom_workflow_events, workflow_tasks TO signal_app;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO signal_app;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['custom_workflows', 'custom_workflow_enrollments', 'custom_workflow_step_runs',
    'custom_workflow_segment_members', 'custom_workflow_events', 'workflow_tasks'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING (organization_id = ANY (app_org_ids())) '
      'WITH CHECK (organization_id = ANY (app_org_ids()))', t);
  END LOOP;
END $$;
