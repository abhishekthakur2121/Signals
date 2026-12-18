-- 0007_deliverability: DNS health checks, mailbox warm-up, auto-pause safety, recipient time-zone
-- send windows and A/B subject tests.
--
-- Follows the 0001 isolation model: organization_id on every business row, RLS forced.

-- ───────────────────────── per-business settings ─────────────────────────
-- One row per business. A missing row means "all defaults" (the code applies the same defaults),
-- so businesses created before or after this migration behave identically.
CREATE TABLE deliverability_settings (
  organization_id       uuid PRIMARY KEY REFERENCES organizations(id),
  -- Fallback time zone for send windows when a contact has none (IANA name, checked by the app).
  timezone              text NOT NULL DEFAULT 'Europe/London' CHECK (length(timezone) BETWEEN 1 AND 64),
  -- Auto-pause safety. On by default.
  auto_pause            boolean NOT NULL DEFAULT true,
  min_sends             int NOT NULL DEFAULT 50 CHECK (min_sends BETWEEN 1 AND 100000),
  max_bounce_rate       numeric(6,5) NOT NULL DEFAULT 0.05 CHECK (max_bounce_rate > 0 AND max_bounce_rate <= 1),
  max_complaint_rate    numeric(6,5) NOT NULL DEFAULT 0.003 CHECK (max_complaint_rate > 0 AND max_complaint_rate <= 1),
  max_unsubscribe_rate  numeric(6,5) NOT NULL DEFAULT 0.02 CHECK (max_unsubscribe_rate > 0 AND max_unsubscribe_rate <= 1),
  -- Mailbox rates are measured over this many days (campaign rates over the whole campaign).
  rolling_days          int NOT NULL DEFAULT 7 CHECK (rolling_days BETWEEN 1 AND 90),
  -- Where auto-pause alerts are emailed. NULL = the business's owners and admins.
  alert_email           text CHECK (alert_email IS NULL OR (length(alert_email) <= 320 AND alert_email ~* '^[^@\s]+@[^@\s]+\.[^@\s]+$')),
  updated_at            timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER deliverability_settings_updated_at BEFORE UPDATE ON deliverability_settings
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ───────────────────────── DNS checks ─────────────────────────
ALTER TABLE sending_domains
  -- DKIM selector to look up (<selector>._domainkey.<domain>). NULL = try the provider's usual ones.
  ADD COLUMN dkim_selector text CHECK (dkim_selector ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$'),
  -- SPF include the provider needs (e.g. _spf.google.com). NULL = derived from the mailboxes' provider.
  ADD COLUMN spf_include   text CHECK (spf_include ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,252}$'),
  ADD COLUMN mx_status     text NOT NULL DEFAULT 'unknown' CHECK (mx_status IN ('pass', 'warn', 'fail', 'unknown')),
  -- Last full result (per check: status, what was found, how to fix it).
  ADD COLUMN dns_results   jsonb;

-- ───────────────────────── mailboxes: warm-up and safety ─────────────────────────
ALTER TABLE mailboxes
  -- Warm-up ramp. NULL start date = no warm-up (the daily limit applies as is).
  ADD COLUMN warmup_start_date   date,
  ADD COLUMN warmup_start_volume int NOT NULL DEFAULT 20 CHECK (warmup_start_volume BETWEEN 1 AND 5000),
  ADD COLUMN warmup_growth_pct   numeric(5,2) NOT NULL DEFAULT 20 CHECK (warmup_growth_pct > 0 AND warmup_growth_pct <= 100),
  -- Ramp target. NULL = the mailbox's daily limit.
  ADD COLUMN warmup_target       int CHECK (warmup_target BETWEEN 1 AND 5000),
  -- Why the system paused it (auto-pause), shown in the UI. Cleared on resume.
  ADD COLUMN paused_reason       text,
  -- Safety rates only count mail sent after this (set when someone resumes after an auto-pause).
  ADD COLUMN safety_reset_at     timestamptz;

-- ───────────────────────── campaigns: safety, send window, A/B ─────────────────────────
ALTER TABLE campaigns
  ADD COLUMN paused_reason     text,
  ADD COLUMN safety_reset_at   timestamptz,
  -- {"days":[1,2,3,4,5],"start":"09:00","end":"17:00"} in the recipient's local time. NULL = any time.
  ADD COLUMN send_window       jsonb CHECK (send_window IS NULL OR jsonb_typeof(send_window) = 'object'),
  -- A/B subject test: 2–4 subject lines. Variant n of a message uses subject_variants[n + 1].
  ADD COLUMN subject_variants  text[] CHECK (subject_variants IS NULL OR cardinality(subject_variants) BETWEEN 2 AND 4),
  -- Auto-winner: only this % of recipients get the test; the rest wait for the winner.
  ADD COLUMN ab_test_pct       int CHECK (ab_test_pct BETWEEN 5 AND 90),
  ADD COLUMN ab_wait_hours     int NOT NULL DEFAULT 4 CHECK (ab_wait_hours BETWEEN 1 AND 336),
  ADD COLUMN ab_winner         smallint CHECK (ab_winner BETWEEN 0 AND 3),
  ADD COLUMN ab_decided_at     timestamptz;

-- ───────────────────────── messages / contacts ─────────────────────────
ALTER TABLE messages ADD COLUMN ab_variant smallint CHECK (ab_variant BETWEEN 0 AND 3);
CREATE INDEX messages_campaign_variant_idx ON messages (organization_id, campaign_id, ab_variant) WHERE campaign_id IS NOT NULL;
CREATE INDEX messages_mailbox_accepted_idx ON messages (organization_id, mailbox_id, accepted_at) WHERE accepted_at IS NOT NULL;

-- Recipient time zone (IANA name such as America/New_York, checked by the app). NULL = business default.
ALTER TABLE contacts ADD COLUMN timezone text CHECK (length(timezone) BETWEEN 1 AND 64);

-- ───────────────────────── alerts ─────────────────────────
ALTER TABLE deliverability_alerts
  ADD COLUMN source          text NOT NULL DEFAULT 'manual'
                             CHECK (source IN ('manual', 'auto_pause_campaign', 'auto_pause_mailbox', 'dns')),
  ADD COLUMN campaign_id     uuid,
  ADD COLUMN mailbox_id      uuid,
  ADD COLUMN acknowledged_by uuid REFERENCES users(id);
CREATE INDEX deliverability_alerts_open_idx ON deliverability_alerts (organization_id, created_at DESC) WHERE resolved_at IS NULL;

-- Auto-pause emails the business. Extend the internal notification kinds.
ALTER TABLE notifications DROP CONSTRAINT IF EXISTS notifications_kind_check;
ALTER TABLE notifications ADD CONSTRAINT notifications_kind_check
  CHECK (kind IN ('lead_assigned', 'lead_reply', 'lead_reminder', 'inbound_ack', 'deliverability_alert'));

-- ───────────────────────── grants & RLS ─────────────────────────
GRANT SELECT, INSERT, UPDATE ON deliverability_settings TO signal_app;
ALTER TABLE deliverability_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE deliverability_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON deliverability_settings
  USING (organization_id = ANY (app_org_ids())) WITH CHECK (organization_id = ANY (app_org_ids()));
