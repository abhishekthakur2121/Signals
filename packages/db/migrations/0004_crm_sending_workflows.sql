-- 0004_crm_sending_workflows: lead CRM (scoring, owners, round-robin assignment), email sending,
-- prebuilt workflows, owner notifications, inbound web forms and reply ingestion.
--
-- Everything business-owned follows the 0001 isolation model: organization_id on every row,
-- RLS forced, composite (organization_id, id) foreign keys.

-- ───────────────────────── settings ─────────────────────────
ALTER TABLE organizations
  -- A contact becomes a lead (and is assigned an owner) when genuine engagement reaches this score.
  ADD COLUMN lead_threshold int NOT NULL DEFAULT 30 CHECK (lead_threshold BETWEEN 1 AND 500),
  -- Leads at or above this score are shown as "hot".
  ADD COLUMN hot_threshold  int NOT NULL DEFAULT 60 CHECK (hot_threshold BETWEEN 1 AND 1000);

-- SMTP credentials are never stored in the database: a mailbox names the environment variable
-- that holds its SMTP URL (default SMTP_URL).
ALTER TABLE mailboxes
  ADD COLUMN smtp_ref     text CHECK (smtp_ref ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  ADD COLUMN last_sent_at timestamptz;

-- ───────────────────────── lead owners & leads ─────────────────────────
-- People leads are assigned to (for example Jonathan in sales). They do not need a Signal login;
-- user_id links one if they have.
CREATE TABLE lead_owners (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id  uuid NOT NULL REFERENCES organizations(id),
  name             text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  email            text NOT NULL CHECK (length(email) <= 320 AND email ~* '^[^@\s]+@[^@\s]+\.[^@\s]+$'),
  user_id          uuid REFERENCES users(id),
  active           boolean NOT NULL DEFAULT true,
  last_assigned_at timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, id)
);
CREATE UNIQUE INDEX lead_owners_email_uq ON lead_owners (organization_id, lower(email));

CREATE TABLE leads (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL,
  contact_id        uuid NOT NULL,
  owner_id          uuid,
  -- engaged = some genuine engagement but below the lead threshold (no owner yet)
  status            text NOT NULL DEFAULT 'engaged'
                    CHECK (status IN ('engaged', 'new', 'contacted', 'qualified', 'won', 'lost')),
  source            text NOT NULL CHECK (source IN ('outbound', 'inbound', 'manual')),
  score             int NOT NULL DEFAULT 0,
  genuine_clicks    int NOT NULL DEFAULT 0,
  bot_clicks        int NOT NULL DEFAULT 0,
  replies           int NOT NULL DEFAULT 0,
  first_campaign_id uuid,
  assigned_at       timestamptz,
  reminded_at       timestamptz,
  last_activity_at  timestamptz NOT NULL DEFAULT now(),
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, id),
  UNIQUE (organization_id, contact_id),
  FOREIGN KEY (organization_id) REFERENCES organizations(id),
  FOREIGN KEY (organization_id, contact_id) REFERENCES contacts (organization_id, id),
  FOREIGN KEY (organization_id, owner_id) REFERENCES lead_owners (organization_id, id),
  FOREIGN KEY (organization_id, first_campaign_id) REFERENCES campaigns (organization_id, id)
);
CREATE INDEX leads_org_status_idx ON leads (organization_id, status, last_activity_at DESC);
CREATE INDEX leads_owner_idx ON leads (organization_id, owner_id);
CREATE TRIGGER leads_updated_at BEFORE UPDATE ON leads FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- Timeline of a lead. dedupe_key makes scoring idempotent (a retried job never scores twice).
CREATE TABLE lead_activities (
  id               bigserial PRIMARY KEY,
  organization_id  uuid NOT NULL,
  lead_id          uuid NOT NULL,
  kind             text NOT NULL CHECK (kind IN ('genuine_click', 'human_open', 'bot_click', 'reply', 'auto_reply',
                     'bounce', 'inbound_form', 'assigned', 'status', 'note', 'followup_sent', 'notified', 'unsubscribed')),
  points           int NOT NULL DEFAULT 0,
  detail           jsonb NOT NULL DEFAULT '{}'::jsonb,
  dedupe_key       text,
  actor_user_id    uuid REFERENCES users(id),
  at               timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (organization_id, lead_id) REFERENCES leads (organization_id, id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX lead_activities_dedupe_uq ON lead_activities (organization_id, dedupe_key) WHERE dedupe_key IS NOT NULL;
CREATE INDEX lead_activities_lead_idx ON lead_activities (organization_id, lead_id, at DESC);

-- ───────────────────────── workflows ─────────────────────────
-- Prebuilt workflows, one row per business per workflow. Behaviour is code; rows hold on/off and settings.
CREATE TABLE workflows (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id  uuid NOT NULL REFERENCES organizations(id),
  key              text NOT NULL CHECK (key IN ('genuine_click_lead', 'reply_hot_lead', 'no_engagement_followup',
                     'opened_no_click_followup', 'clicked_no_reply_followup', 'bot_only_tag', 'inbound_lead',
                     'lead_reminder', 'unsubscribe_stop')),
  name             text NOT NULL,
  description      text NOT NULL,
  trigger          text NOT NULL,
  sort             int NOT NULL DEFAULT 0,
  is_active        boolean NOT NULL DEFAULT true,
  locked           boolean NOT NULL DEFAULT false,   -- compliance rules that cannot be switched off
  config           jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, id),
  UNIQUE (organization_id, key),
  CHECK (NOT locked OR is_active)
);
CREATE TRIGGER workflows_updated_at BEFORE UPDATE ON workflows FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- A sent email waiting for a timed workflow check (e.g. "no engagement after 3 days").
CREATE TABLE workflow_enrollments (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id  uuid NOT NULL,
  workflow_id      uuid NOT NULL,
  contact_id       uuid NOT NULL,
  message_id       uuid NOT NULL,
  status           text NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting', 'done', 'skipped', 'cancelled')),
  due_at           timestamptz NOT NULL,
  outcome          text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  finished_at      timestamptz,
  UNIQUE (workflow_id, message_id),
  FOREIGN KEY (organization_id, workflow_id) REFERENCES workflows (organization_id, id),
  FOREIGN KEY (organization_id, contact_id) REFERENCES contacts (organization_id, id),
  FOREIGN KEY (organization_id, message_id) REFERENCES messages (organization_id, id)
);
CREATE INDEX workflow_enrollments_due_idx ON workflow_enrollments (due_at) WHERE status = 'waiting';
CREATE INDEX workflow_enrollments_contact_idx ON workflow_enrollments (organization_id, contact_id) WHERE status = 'waiting';

-- ───────────────────────── messages: sending state ─────────────────────────
ALTER TABLE messages
  ADD COLUMN kind                text NOT NULL DEFAULT 'campaign' CHECK (kind IN ('campaign', 'followup')),
  ADD COLUMN workflow_id         uuid,
  ADD COLUMN parent_message_id   uuid,
  ADD COLUMN subject             text,          -- rendered subject, recorded at send time
  ADD COLUMN followup_text       text,          -- body of a workflow follow-up (plain text, personalised at send)
  ADD COLUMN sent_via            text CHECK (sent_via IN ('capture', 'smtp')),
  ADD COLUMN attempts            int NOT NULL DEFAULT 0,
  ADD COLUMN last_error          text,
  ADD COLUMN dispatch_started_at timestamptz,
  ADD FOREIGN KEY (organization_id, workflow_id) REFERENCES workflows (organization_id, id),
  ADD FOREIGN KEY (organization_id, parent_message_id) REFERENCES messages (organization_id, id);
CREATE INDEX messages_contact_idx ON messages (organization_id, contact_id);

-- ───────────────────────── notifications (internal emails) ─────────────────────────
-- Alerts to lead owners and acknowledgements of inbound enquiries. Not marketing, so they do not
-- go through the marketing pre-send check, but they do go through the same test-mode safety.
CREATE TABLE notifications (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id  uuid NOT NULL REFERENCES organizations(id),
  lead_id          uuid,
  kind             text NOT NULL CHECK (kind IN ('lead_assigned', 'lead_reply', 'lead_reminder', 'inbound_ack')),
  to_email         text NOT NULL,
  subject          text NOT NULL,
  text_body        text NOT NULL,
  dedupe_key       text NOT NULL,
  status           text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'sending', 'sent', 'failed', 'blocked')),
  attempts         int NOT NULL DEFAULT 0,
  last_error       text,
  sent_via         text CHECK (sent_via IN ('capture', 'smtp')),
  sent_at          timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, dedupe_key),
  FOREIGN KEY (organization_id, lead_id) REFERENCES leads (organization_id, id) ON DELETE SET NULL (lead_id)
);
CREATE INDEX notifications_queued_idx ON notifications (created_at) WHERE status = 'queued';

-- ───────────────────────── test mailbox ─────────────────────────
-- In EMAIL_MODE=capture nothing leaves the machine: every email is stored here and shown in the app.
CREATE TABLE mail_captures (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id  uuid NOT NULL REFERENCES organizations(id),
  message_id       uuid,
  notification_id  uuid,
  from_addr        text NOT NULL,
  to_addr          text NOT NULL,
  subject          text NOT NULL,
  text_body        text,
  html_body        text,
  headers          jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX mail_captures_org_idx ON mail_captures (organization_id, created_at DESC);

-- ───────────────────────── inbound ─────────────────────────
-- Website enquiry forms. public_key is embedded in the website's HTML, so it is public by design;
-- protection comes from the hidden honeypot field, rate limits and a daily cap.
CREATE TABLE inbound_forms (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id  uuid NOT NULL REFERENCES organizations(id),
  name             text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  public_key       text NOT NULL UNIQUE CHECK (public_key ~ '^[A-Za-z0-9_-]{20,64}$'),
  recipient_type   text NOT NULL DEFAULT 'corporate' CHECK (recipient_type IN ('corporate', 'individual', 'unknown')),
  success_url      text CHECK (success_url ~* '^https?://'),
  send_ack         boolean NOT NULL DEFAULT false,
  active           boolean NOT NULL DEFAULT true,
  daily_cap        int NOT NULL DEFAULT 500 CHECK (daily_cap BETWEEN 1 AND 100000),
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, id)
);

-- IMAP polling position per mailbox account (no tenant data).
CREATE TABLE imap_cursors (
  account      text PRIMARY KEY,
  uidvalidity  bigint NOT NULL,
  last_uid     bigint NOT NULL DEFAULT 0,
  updated_at   timestamptz NOT NULL DEFAULT now()
);

-- Outbox retry bookkeeping (inline mode without Redis).
ALTER TABLE outbox ADD COLUMN attempts int NOT NULL DEFAULT 0, ADD COLUMN last_error text;

-- ───────────────────────── lookups for public entry points ─────────────────────────
-- The tracking service receives form posts and the worker receives replies before it knows the
-- business. These return only the ids needed to open a tenant-scoped transaction.
CREATE OR REPLACE FUNCTION resolve_inbound_form(p_key text)
RETURNS TABLE (form_id uuid, organization_id uuid, group_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT f.id, f.organization_id, o.group_id
  FROM inbound_forms f JOIN organizations o ON o.id = f.organization_id
  WHERE f.public_key = p_key AND f.active
$$;

CREATE OR REPLACE FUNCTION resolve_message_header(p_header text)
RETURNS TABLE (organization_id uuid, message_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT m.organization_id, m.id FROM messages m
  WHERE m.message_id_header IN (p_header, '<' || btrim(p_header, '<>') || '>', btrim(p_header, '<>'))
  LIMIT 1
$$;

-- Creates the prebuilt workflows for a business (idempotent).
CREATE OR REPLACE FUNCTION ensure_prebuilt_workflows(p_org uuid)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_prev text := current_setting('app.org_ids', true);
BEGIN
  PERFORM set_config('app.org_ids', '{' || p_org || '}', true);
  INSERT INTO workflows (organization_id, key, name, description, trigger, sort, is_active, locked, config) VALUES
  (p_org, 'genuine_click_lead', 'Genuine click → lead for an owner',
   'When a real person clicks (not a scanner or bot), add points to their lead score. Once the score reaches the lead threshold, assign an owner by round robin and email them the details.',
   'Genuine click', 10, true, false, '{}'),
  (p_org, 'reply_hot_lead', 'Reply → hot lead, stop follow-ups',
   'When someone replies, stop every automatic follow-up to them, add 50 points, assign an owner if they have none and email the owner the reply.',
   'Reply received', 20, true, false, '{}'),
  (p_org, 'no_engagement_followup', 'No engagement → one follow-up',
   'If nobody genuinely clicked, opened or replied 3 days after the email was delivered, send one short follow-up in the same thread. Bot clicks do not count as engagement.',
   'No genuine engagement', 30, true, false,
   '{"delay_hours": 72, "body": "Hi {{first_name|there}},\n\nJust bringing my note below back to the top of your inbox in case it got buried. Is this worth a quick chat?\n\nThanks,\n{{sender_name}}"}'),
  (p_org, 'opened_no_click_followup', 'Opened, no click → follow-up',
   'If the email was opened by a person (not Apple Mail or a scanner) but nothing was clicked after 2 days, send one follow-up. Needs open tracking switched on for this business.',
   'Human open, no click', 40, true, false,
   '{"delay_hours": 48, "body": "Hi {{first_name|there}},\n\nFollowing up on my last email. Happy to send over a short summary if that is easier than a call.\n\nBest,\n{{sender_name}}"}'),
  (p_org, 'clicked_no_reply_followup', 'Clicked, no reply → follow-up',
   'If someone genuinely clicked but has not replied after 2 days and their owner has not moved the lead on, send one follow-up. Off by default so owners can reach out personally first.',
   'Genuine click, no reply', 50, false, false,
   '{"delay_hours": 48, "body": "Hi {{first_name|there}},\n\nI hope the information was useful. If you have any questions, just reply here and I will get straight back to you.\n\nBest,\n{{sender_name}}"}'),
  (p_org, 'bot_only_tag', 'Bot-only clicks → tag, never a lead',
   'If every click on an email came from scanners or bots, tag the contact "bot-clicks-only" so it is easy to see. They never become a lead and still count as not engaged.',
   'Only bot clicks', 60, true, false, '{}'),
  (p_org, 'inbound_lead', 'Website enquiry → lead for an owner',
   'When someone submits a website form, create or update the contact, create a lead with 60 points, assign an owner straight away and email them the enquiry. Form spam caught by the hidden field is discarded.',
   'Website form submitted', 70, true, false, '{}'),
  (p_org, 'lead_reminder', 'New lead not actioned → remind owner',
   'If a lead is still marked New 24 hours after it was assigned, email the owner a reminder (once).',
   'Lead idle', 80, true, false, '{"after_hours": 24}'),
  (p_org, 'unsubscribe_stop', 'Unsubscribe, objection or bounce → stop',
   'Unsubscribes, objections, spam complaints and hard bounces stop every email to that person at once. Required by law, so it cannot be switched off.',
   'Opt-out or bounce', 90, true, true, '{}')
  ON CONFLICT (organization_id, key) DO NOTHING;
  PERFORM set_config('app.org_ids', COALESCE(v_prev, ''), true);
END $$;

CREATE OR REPLACE FUNCTION organizations_prebuilt_workflows() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM ensure_prebuilt_workflows(NEW.id);
  RETURN NEW;
END $$;
CREATE TRIGGER organizations_workflows AFTER INSERT ON organizations
  FOR EACH ROW EXECUTE FUNCTION organizations_prebuilt_workflows();

DO $$
DECLARE o uuid;
BEGIN
  FOR o IN SELECT id FROM organizations LOOP PERFORM ensure_prebuilt_workflows(o); END LOOP;
END $$;

-- Erasure now also removes CRM data about the person (lead timeline, notifications, test copies).
CREATE OR REPLACE FUNCTION erase_contact(p_org uuid, p_contact uuid)
RETURNS TABLE (events_scrubbed int)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_email text;
  v_group uuid;
  v_n int;
BEGIN
  IF NOT (p_org = ANY (app_org_ids())) THEN
    RAISE EXCEPTION 'organization not in scope' USING ERRCODE = '42501';
  END IF;
  SELECT c.email_normalized, o.group_id INTO v_email, v_group
  FROM contacts c JOIN organizations o ON o.id = c.organization_id
  WHERE c.id = p_contact AND c.organization_id = p_org;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'contact not found' USING ERRCODE = 'P0002';
  END IF;

  IF v_email NOT LIKE 'erased:%' THEN
    INSERT INTO suppressions (group_id, organization_id, email_hash, reason)
    VALUES (v_group, p_org, sha256(convert_to(v_email, 'UTF8')), 'erasure')
    ON CONFLICT (organization_id, email_hash) WHERE organization_id IS NOT NULL DO NOTHING;
  END IF;

  UPDATE contacts SET
    email = 'erased:' || id, email_normalized = 'erased:' || id,
    first_name = NULL, last_name = NULL, company = NULL, consent_evidence = NULL,
    source = NULL, custom_fields = '{}'::jsonb, tags = '{}', status = 'erased'
  WHERE id = p_contact AND organization_id = p_org;

  UPDATE raw_events e SET ip = NULL, user_agent = NULL, accept_language = NULL, headers = '{}'::jsonb
  FROM messages m
  WHERE m.contact_id = p_contact AND m.organization_id = p_org
    AND e.organization_id = p_org AND e.message_id = m.id;
  GET DIAGNOSTICS v_n = ROW_COUNT;

  UPDATE inbound_events i SET data = '{}'::jsonb
  FROM messages m
  WHERE m.contact_id = p_contact AND m.organization_id = p_org
    AND i.organization_id = p_org AND i.message_id = m.id;

  UPDATE messages SET status = 'blocked', blocked_reason = 'erased'
  WHERE organization_id = p_org AND contact_id = p_contact AND status = 'queued';
  UPDATE workflow_enrollments SET status = 'cancelled', outcome = 'erased', finished_at = now()
  WHERE organization_id = p_org AND contact_id = p_contact AND status = 'waiting';
  DELETE FROM mail_captures mc USING messages m
  WHERE mc.organization_id = p_org AND m.organization_id = p_org AND mc.message_id = m.id AND m.contact_id = p_contact;
  DELETE FROM notifications n USING leads l
  WHERE n.organization_id = p_org AND l.organization_id = p_org AND n.lead_id = l.id AND l.contact_id = p_contact;
  DELETE FROM leads WHERE organization_id = p_org AND contact_id = p_contact;   -- activities cascade

  RETURN QUERY SELECT v_n;
END $$;

REVOKE ALL ON FUNCTION resolve_inbound_form(text), resolve_message_header(text), ensure_prebuilt_workflows(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION resolve_inbound_form(text), resolve_message_header(text), ensure_prebuilt_workflows(uuid) TO signal_app;

-- ───────────────────────── grants & RLS ─────────────────────────
GRANT SELECT, INSERT, UPDATE, DELETE ON lead_owners, leads, workflow_enrollments, notifications,
  mail_captures, inbound_forms TO signal_app;
GRANT SELECT, INSERT, UPDATE ON workflows TO signal_app;          -- prebuilt rows are never deleted
GRANT SELECT, INSERT, DELETE ON lead_activities TO signal_app;    -- timeline entries are not edited
GRANT SELECT, INSERT, UPDATE ON imap_cursors TO signal_app;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO signal_app;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['lead_owners', 'leads', 'lead_activities', 'workflows', 'workflow_enrollments',
    'notifications', 'mail_captures', 'inbound_forms'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING (organization_id = ANY (app_org_ids())) '
      'WITH CHECK (organization_id = ANY (app_org_ids()))', t);
  END LOOP;
END $$;
