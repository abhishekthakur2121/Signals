-- 0011_reports: Analytics & reports. Saved (custom) reports, scheduled report emails, and the
-- indexes the report screens need to stay fast at 100k+ contacts per business.
--
-- Follows the 0001 isolation model: organization_id on every business row, RLS forced, composite
-- (organization_id, id) foreign keys. Saved reports may also belong to the whole group
-- (organization_id NULL): those are visible only to group admins and group analysts.

-- ───────────────────────── helpers ─────────────────────────
-- Is the acting user (app.user_id) a group admin/analyst of the acting group (app.group_id)?
-- users is an auth table outside RLS that signal_app may read; system jobs (no user) get false.
CREATE OR REPLACE FUNCTION app_is_group_user() RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT EXISTS (
    SELECT 1 FROM users u
    WHERE u.id = NULLIF(current_setting('app.user_id', true), '')::uuid
      AND u.group_id = app_group_id()
      AND u.group_role IS NOT NULL
      AND u.disabled_at IS NULL)
$$;

-- ───────────────────────── saved reports ─────────────────────────
-- A report definition from the custom report builder: metric set, dimension, filters, date range.
-- The definition is data only (validated by the app); it never contains SQL.
CREATE TABLE saved_reports (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  group_id         uuid NOT NULL REFERENCES groups(id),
  -- NULL = a group-level report (all businesses), for group admins and analysts only.
  organization_id  uuid REFERENCES organizations(id),
  name             text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  description      text CHECK (length(description) <= 500),
  config           jsonb NOT NULL CHECK (jsonb_typeof(config) = 'object' AND length(config::text) <= 8000),
  created_by       uuid REFERENCES users(id),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, id)
);
-- Saved-report list of one business, by name.
CREATE INDEX saved_reports_org_idx ON saved_reports (organization_id, name) WHERE organization_id IS NOT NULL;
-- Group-level saved reports, by name.
CREATE INDEX saved_reports_group_idx ON saved_reports (group_id, name) WHERE organization_id IS NULL;
CREATE TRIGGER saved_reports_updated_at BEFORE UPDATE ON saved_reports FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ───────────────────────── scheduled report emails ─────────────────────────
-- A business saved report emailed weekly or monthly to chosen team members (user ids; resolved and
-- access-checked again at send time). The worker queues the summary through the notifications table,
-- so it goes through the same test-mode safety (capture / EMAIL_ALLOWLIST) as every internal email.
CREATE TABLE report_schedules (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id  uuid NOT NULL REFERENCES organizations(id),
  report_id        uuid NOT NULL,
  frequency        text NOT NULL CHECK (frequency IN ('weekly', 'monthly')),
  weekday          smallint NOT NULL DEFAULT 1 CHECK (weekday BETWEEN 1 AND 7),     -- ISO: 1 = Monday (weekly)
  month_day        smallint NOT NULL DEFAULT 1 CHECK (month_day BETWEEN 1 AND 28),  -- monthly
  hour             smallint NOT NULL DEFAULT 8 CHECK (hour BETWEEN 0 AND 23),       -- local hour in timezone
  timezone         text NOT NULL DEFAULT 'Europe/London' CHECK (length(timezone) BETWEEN 1 AND 64),
  recipients       uuid[] NOT NULL CHECK (cardinality(recipients) BETWEEN 1 AND 50),
  active           boolean NOT NULL DEFAULT true,
  -- The next slot. The worker sends once per slot (notifications.dedupe_key includes it) and then
  -- moves this forward, so a retried or duplicated job never emails twice.
  next_run_at      timestamptz NOT NULL,
  last_run_at      timestamptz,
  last_period      text,
  last_error       text,
  created_by       uuid REFERENCES users(id),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, id),
  FOREIGN KEY (organization_id, report_id) REFERENCES saved_reports (organization_id, id) ON DELETE CASCADE
);
-- Worker: due schedules of one business.
CREATE INDEX report_schedules_due_idx ON report_schedules (organization_id, next_run_at) WHERE active;
-- Schedules of one saved report (report page, cascade delete).
CREATE INDEX report_schedules_report_idx ON report_schedules (organization_id, report_id);
CREATE TRIGGER report_schedules_updated_at BEFORE UPDATE ON report_schedules FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- Scheduled report summaries go through the internal notification queue. Extend the allowed kinds
-- without dropping any kind another migration may have added before this one.
DO $$
DECLARE def text;
BEGIN
  SELECT pg_get_constraintdef(oid) INTO def FROM pg_constraint
  WHERE conname = 'notifications_kind_check' AND conrelid = 'notifications'::regclass;
  IF def IS NOT NULL AND position('scheduled_report' IN def) = 0 AND position(']' IN def) > 0 THEN
    ALTER TABLE notifications DROP CONSTRAINT notifications_kind_check;
    EXECUTE 'ALTER TABLE notifications ADD CONSTRAINT notifications_kind_check '
      || regexp_replace(def, '\]', ', ''scheduled_report''::text]');
  END IF;
END $$;

-- ───────────────────────── report indexes ─────────────────────────
-- Mirrored by REPORT_INDEXES in src/schema.ts (test/reports.test.ts checks both agree).
-- Every report query also carries the RLS predicate, so each index leads with organization_id.

-- "Emails sent in the period" is the cohort behind every email report (performance, campaign
-- comparison, funnel, audience, mailboxes, custom reports). The existing message indexes lead with
-- campaign, mailbox or contact, or are partial, so a date range over a whole business had none.
CREATE INDEX IF NOT EXISTS messages_org_created_idx ON messages (organization_id, created_at);
-- Leads created in the period (leads by source and status, new-lead KPIs).
CREATE INDEX IF NOT EXISTS leads_org_created_idx ON leads (organization_id, created_at);
-- Owner leaderboard: leads assigned in the period. Partial: unassigned leads are never counted.
CREATE INDEX IF NOT EXISTS leads_org_assigned_idx ON leads (organization_id, assigned_at) WHERE assigned_at IS NOT NULL;
-- Leads won in the period and owner response times both read status changes by date; the existing
-- timeline index leads with lead_id.
CREATE INDEX IF NOT EXISTS lead_activities_org_kind_at_idx ON lead_activities (organization_id, kind, at);
-- Replies and unsubscribes by date (best send time, audience trends); inbound_message_idx leads with message_id.
CREATE INDEX IF NOT EXISTS inbound_org_type_time_idx ON inbound_events (organization_id, type, occurred_at);
-- Workflow report: enrolments per workflow in the period.
CREATE INDEX IF NOT EXISTS workflow_enrollments_org_created_idx ON workflow_enrollments (organization_id, workflow_id, created_at);

-- ───────────────────────── grants & RLS ─────────────────────────
GRANT SELECT, INSERT, UPDATE, DELETE ON saved_reports, report_schedules TO signal_app;
GRANT EXECUTE ON FUNCTION app_is_group_user() TO signal_app;

ALTER TABLE saved_reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE saved_reports FORCE ROW LEVEL SECURITY;
-- Business reports: in scope like every tenant row. Group reports: only group admins/analysts of
-- that group. Writes must also carry the acting group.
CREATE POLICY report_scope ON saved_reports
  USING (organization_id = ANY (app_org_ids())
         OR (organization_id IS NULL AND group_id = app_group_id() AND app_is_group_user()))
  WITH CHECK (group_id = app_group_id()
              AND (organization_id = ANY (app_org_ids()) OR (organization_id IS NULL AND app_is_group_user())));

ALTER TABLE report_schedules ENABLE ROW LEVEL SECURITY;
ALTER TABLE report_schedules FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON report_schedules
  USING (organization_id = ANY (app_org_ids())) WITH CHECK (organization_id = ANY (app_org_ids()));
