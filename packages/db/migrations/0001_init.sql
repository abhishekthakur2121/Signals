-- 0001_init: tenancy, auth, compliance, contacts, sending, campaigns, tracking, classification, rollups.
--
-- Isolation model
--   * Tenant = organization (one per business). Every tenant table carries organization_id.
--   * Row Level Security is enabled AND forced on every tenant table. The application connects
--     as signal_app (NOSUPERUSER, NOBYPASSRLS) and sets, per transaction:
--        app.user_id   uuid of the acting user (or empty for system jobs)
--        app.org_ids   '{uuid,uuid}' the organizations the actor may touch in this transaction
--        app.group_id  uuid of the group (for group-level rows such as group suppressions)
--   * Composite foreign keys (organization_id, id) make cross-business references impossible.

-- ───────────────────────── helpers ─────────────────────────
CREATE OR REPLACE FUNCTION app_org_ids() RETURNS uuid[]
LANGUAGE sql STABLE AS $$
  SELECT COALESCE(NULLIF(current_setting('app.org_ids', true), '')::uuid[], '{}'::uuid[])
$$;

CREATE OR REPLACE FUNCTION app_group_id() RETURNS uuid
LANGUAGE sql STABLE AS $$
  SELECT NULLIF(current_setting('app.group_id', true), '')::uuid
$$;

CREATE OR REPLACE FUNCTION set_updated_at() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END $$;

-- ───────────────────────── tenancy ─────────────────────────
CREATE TABLE groups (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE organizations (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  group_id    uuid NOT NULL REFERENCES groups(id),
  slug        text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9][a-z0-9-]{1,40}$'),
  name        text NOT NULL,
  color       text NOT NULL DEFAULT '#4A5568' CHECK (color ~ '^#[0-9A-Fa-f]{6}$'),
  -- compliance settings per business
  open_tracking_enabled  boolean NOT NULL DEFAULT false,
  click_tracking_enabled boolean NOT NULL DEFAULT true,
  retention_months       int NOT NULL DEFAULT 24 CHECK (retention_months BETWEEN 1 AND 120),
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- ───────────────────────── auth (no RLS: read only by the auth module) ─────────────────────────
CREATE TABLE users (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  group_id         uuid NOT NULL REFERENCES groups(id),
  email            text NOT NULL,
  name             text NOT NULL,
  password_hash    text NOT NULL,
  group_role       text CHECK (group_role IN ('group_admin', 'group_analyst')),
  failed_logins    int NOT NULL DEFAULT 0,
  locked_until     timestamptz,
  disabled_at      timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX users_email_lower_uq ON users (lower(email));

CREATE TABLE memberships (
  user_id          uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  organization_id  uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  role             text NOT NULL CHECK (role IN ('owner', 'admin', 'analyst', 'member', 'viewer')),
  created_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, organization_id)
);

CREATE TABLE sessions (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  token_hash    bytea NOT NULL UNIQUE,          -- sha256 of the opaque cookie token; raw token never stored
  user_id       uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at    timestamptz NOT NULL DEFAULT now(),
  last_seen_at  timestamptz NOT NULL DEFAULT now(),
  expires_at    timestamptz NOT NULL,
  revoked_at    timestamptz,
  ip            inet,
  user_agent    text
);
CREATE INDEX sessions_user_idx ON sessions (user_id);

CREATE TABLE login_attempts (
  id          bigserial PRIMARY KEY,
  email_lower text NOT NULL,
  ip          inet,
  success     boolean NOT NULL,
  at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX login_attempts_ip_at_idx ON login_attempts (ip, at);
CREATE INDEX login_attempts_email_at_idx ON login_attempts (email_lower, at);

-- ───────────────────────── audit (append-only) ─────────────────────────
CREATE TABLE audit_log (
  id               bigserial PRIMARY KEY,
  group_id         uuid NOT NULL REFERENCES groups(id),
  organization_id  uuid REFERENCES organizations(id),
  actor_user_id    uuid REFERENCES users(id),
  action           text NOT NULL,
  entity_type      text,
  entity_id        text,
  metadata         jsonb NOT NULL DEFAULT '{}'::jsonb,
  ip               inet,
  at               timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_org_at_idx ON audit_log (organization_id, at DESC);

-- ───────────────────────── contacts & compliance ─────────────────────────
CREATE TABLE contacts (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id         uuid NOT NULL REFERENCES organizations(id),
  email                   text NOT NULL,
  email_normalized        text NOT NULL,
  first_name              text,
  last_name               text,
  company                 text,
  status                  text NOT NULL DEFAULT 'active'
                          CHECK (status IN ('active', 'unsubscribed', 'bounced', 'complained', 'suppressed', 'erased')),
  -- PECR recipient type: individual subscribers (incl. sole traders) need consent / soft opt-in.
  recipient_type          text NOT NULL DEFAULT 'unknown'
                          CHECK (recipient_type IN ('corporate', 'individual', 'unknown')),
  lawful_basis            text CHECK (lawful_basis IN ('consent', 'legitimate_interests', 'contract', 'soft_opt_in')),
  consent_evidence        jsonb,
  source                  text,
  collected_at            timestamptz,
  privacy_notice_version  text,
  custom_fields           jsonb NOT NULL DEFAULT '{}'::jsonb,
  tags                    text[] NOT NULL DEFAULT '{}',
  created_at              timestamptz NOT NULL DEFAULT now(),
  updated_at              timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, email_normalized),
  UNIQUE (organization_id, id)
);
CREATE INDEX contacts_org_status_idx ON contacts (organization_id, status);
CREATE INDEX contacts_tags_idx ON contacts USING gin (tags);
CREATE TRIGGER contacts_updated_at BEFORE UPDATE ON contacts FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- Suppressions store a sha256 of the normalized email so erased contacts stay suppressed.
-- organization_id NULL = group-wide suppression (applies to every business in the group).
CREATE TABLE suppressions (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  group_id         uuid NOT NULL REFERENCES groups(id),
  organization_id  uuid REFERENCES organizations(id),
  email_hash       bytea NOT NULL,
  reason           text NOT NULL CHECK (reason IN ('unsubscribe', 'hard_bounce', 'complaint', 'objection', 'erasure', 'manual')),
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX suppressions_org_uq ON suppressions (organization_id, email_hash) WHERE organization_id IS NOT NULL;
CREATE UNIQUE INDEX suppressions_group_uq ON suppressions (group_id, email_hash) WHERE organization_id IS NULL;

-- ───────────────────────── sending infrastructure ─────────────────────────
CREATE TABLE sending_domains (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id  uuid NOT NULL REFERENCES organizations(id),
  domain           text NOT NULL UNIQUE,
  tracking_domain  text UNIQUE,
  spf_status       text NOT NULL DEFAULT 'unknown' CHECK (spf_status IN ('pass', 'warn', 'fail', 'unknown')),
  dkim_status      text NOT NULL DEFAULT 'unknown' CHECK (dkim_status IN ('pass', 'warn', 'fail', 'unknown')),
  dmarc_status     text NOT NULL DEFAULT 'unknown' CHECK (dmarc_status IN ('pass', 'warn', 'fail', 'unknown')),
  tracking_status  text NOT NULL DEFAULT 'unknown' CHECK (tracking_status IN ('pass', 'warn', 'fail', 'unknown')),
  reputation       text CHECK (reputation IN ('high', 'medium', 'low', 'bad')),
  dns_checked_at   timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, id)
);

CREATE TABLE mailboxes (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id  uuid NOT NULL,
  domain_id        uuid NOT NULL,
  address          text NOT NULL UNIQUE,
  display_name     text NOT NULL,
  provider         text NOT NULL CHECK (provider IN ('google', 'microsoft', 'smtp', 'ses')),
  daily_limit      int NOT NULL DEFAULT 30 CHECK (daily_limit BETWEEN 1 AND 5000),
  status           text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'restricted', 'disconnected')),
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, id),
  FOREIGN KEY (organization_id, domain_id) REFERENCES sending_domains (organization_id, id)
);

CREATE TABLE deliverability_alerts (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id  uuid NOT NULL REFERENCES organizations(id),
  severity         text NOT NULL CHECK (severity IN ('info', 'warning', 'critical')),
  title            text NOT NULL,
  target           text NOT NULL,
  action           text NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  resolved_at      timestamptz
);
CREATE INDEX alerts_open_idx ON deliverability_alerts (organization_id) WHERE resolved_at IS NULL;

-- ───────────────────────── content & campaigns ─────────────────────────
CREATE TABLE templates (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id  uuid NOT NULL REFERENCES organizations(id),
  name             text NOT NULL,
  subject          text NOT NULL,
  format           text NOT NULL CHECK (format IN ('multipart', 'text', 'html')),
  html_body        text,
  text_body        text,
  version          int NOT NULL DEFAULT 1,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, id),
  CHECK ((format = 'text'  AND text_body IS NOT NULL)
      OR (format = 'html'  AND html_body IS NOT NULL)
      OR (format = 'multipart' AND html_body IS NOT NULL AND text_body IS NOT NULL))
);
CREATE TRIGGER templates_updated_at BEFORE UPDATE ON templates FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE campaigns (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id  uuid NOT NULL,
  name             text NOT NULL,
  status           text NOT NULL DEFAULT 'draft'
                   CHECK (status IN ('draft', 'scheduled', 'sending', 'paused', 'completed', 'cancelled')),
  domain_id        uuid,
  mailbox_id       uuid,
  template_id      uuid,
  created_by       uuid REFERENCES users(id),
  started_at       timestamptz,
  completed_at     timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, id),
  FOREIGN KEY (organization_id) REFERENCES organizations(id),
  FOREIGN KEY (organization_id, domain_id) REFERENCES sending_domains (organization_id, id),
  FOREIGN KEY (organization_id, mailbox_id) REFERENCES mailboxes (organization_id, id),
  FOREIGN KEY (organization_id, template_id) REFERENCES templates (organization_id, id)
);
CREATE INDEX campaigns_org_idx ON campaigns (organization_id, created_at DESC);

CREATE TABLE links (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id  uuid NOT NULL,
  campaign_id      uuid NOT NULL,
  url              text NOT NULL CHECK (url ~* '^https?://'),
  label            text NOT NULL,
  is_honeypot      boolean NOT NULL DEFAULT false,
  UNIQUE (organization_id, id),
  FOREIGN KEY (organization_id, campaign_id) REFERENCES campaigns (organization_id, id)
);

-- One row per email we intend to send / sent. Message-ID is generated by us before dispatch,
-- so a crash between "dispatching" and "accepted" can be reconciled without double-sending.
CREATE TABLE messages (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id    uuid NOT NULL,
  campaign_id        uuid,
  contact_id         uuid NOT NULL,
  mailbox_id         uuid,
  idempotency_key    text NOT NULL UNIQUE,
  message_id_header  text NOT NULL UNIQUE,
  status             text NOT NULL DEFAULT 'queued'
                     CHECK (status IN ('queued', 'blocked', 'dispatching', 'accepted', 'failed', 'unknown')),
  blocked_reason     text,
  bounce_type        text CHECK (bounce_type IN ('hard', 'soft')),
  scheduled_for      timestamptz,
  accepted_at        timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, id),
  FOREIGN KEY (organization_id, campaign_id) REFERENCES campaigns (organization_id, id),
  FOREIGN KEY (organization_id, contact_id) REFERENCES contacts (organization_id, id),
  FOREIGN KEY (organization_id, mailbox_id) REFERENCES mailboxes (organization_id, id)
);
CREATE INDEX messages_campaign_idx ON messages (organization_id, campaign_id);
CREATE INDEX messages_dispatch_idx ON messages (status, scheduled_for) WHERE status IN ('queued', 'unknown');

-- Replies, bounces, unsubscribes, complaints, conversions.
CREATE TABLE inbound_events (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id  uuid NOT NULL,
  message_id       uuid NOT NULL,
  type             text NOT NULL CHECK (type IN ('reply', 'auto_reply', 'bounce', 'unsubscribe', 'complaint', 'conversion')),
  provider_event_id text,
  occurred_at      timestamptz NOT NULL,
  data             jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at       timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (organization_id, message_id) REFERENCES messages (organization_id, id)
);
-- Duplicate provider webhooks collapse onto one row.
CREATE UNIQUE INDEX inbound_provider_uq ON inbound_events (organization_id, provider_event_id) WHERE provider_event_id IS NOT NULL;
CREATE INDEX inbound_message_idx ON inbound_events (organization_id, message_id, type);

-- ───────────────────────── tracking & classification ─────────────────────────
-- Raw tracking events are append-only and never deleted or edited (only removed by retention).
-- Partitioned by month on occurred_at; the worker creates future partitions.
CREATE TABLE raw_events (
  id               uuid NOT NULL,
  organization_id  uuid NOT NULL,
  message_id       uuid NOT NULL,
  link_id          uuid,
  type             text NOT NULL CHECK (type IN ('open', 'click')),
  occurred_at      timestamptz NOT NULL,
  ip               inet,
  user_agent       text,
  http_method      text NOT NULL DEFAULT 'GET',
  accept_language  text,
  asn              int,
  asn_org          text,
  headers          jsonb NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (id, occurred_at)
) PARTITION BY RANGE (occurred_at);
CREATE TABLE raw_events_default PARTITION OF raw_events DEFAULT;
CREATE INDEX raw_events_message_idx ON raw_events (organization_id, message_id, occurred_at);

CREATE TABLE engagement_rulesets (
  version       int PRIMARY KEY,
  description   text NOT NULL,
  is_current    boolean NOT NULL DEFAULT false,
  activated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX one_current_ruleset ON engagement_rulesets (is_current) WHERE is_current;

-- One classification per (event, ruleset version). New versions add rows; history is never overwritten.
CREATE TABLE event_classifications (
  event_id         uuid NOT NULL,
  occurred_at      timestamptz NOT NULL,
  organization_id  uuid NOT NULL,
  message_id       uuid NOT NULL,
  ruleset_version  int NOT NULL REFERENCES engagement_rulesets(version),
  class            text NOT NULL CHECK (class IN ('likely_human', 'known_automated', 'uncertain', 'unknown', 'machine_open')),
  confidence       numeric(4,3) CHECK (confidence BETWEEN 0 AND 1),
  reasons          jsonb NOT NULL,
  classified_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (event_id, ruleset_version)
);
CREATE INDEX classifications_msg_idx ON event_classifications (organization_id, message_id, ruleset_version);

-- Daily rollups per campaign. Rebuildable from raw + classified data at any time.
CREATE TABLE rollup_campaign_daily (
  organization_id   uuid NOT NULL,
  campaign_id       uuid NOT NULL,
  day               date NOT NULL,
  ruleset_version   int NOT NULL,
  attempted         int NOT NULL DEFAULT 0,
  accepted          int NOT NULL DEFAULT 0,
  hard_bounces      int NOT NULL DEFAULT 0,
  soft_bounces      int NOT NULL DEFAULT 0,
  raw_opens         int NOT NULL DEFAULT 0,
  human_opens       int NOT NULL DEFAULT 0,
  machine_opens     int NOT NULL DEFAULT 0,
  raw_clicks        int NOT NULL DEFAULT 0,
  human_clicks      int NOT NULL DEFAULT 0,
  automated_clicks  int NOT NULL DEFAULT 0,
  uncertain_clicks  int NOT NULL DEFAULT 0,
  unknown_clicks    int NOT NULL DEFAULT 0,
  replies           int NOT NULL DEFAULT 0,
  unsubscribes      int NOT NULL DEFAULT 0,
  complaints        int NOT NULL DEFAULT 0,
  conversions       int NOT NULL DEFAULT 0,
  PRIMARY KEY (organization_id, campaign_id, day, ruleset_version)
);

-- Transactional outbox: rows written in the same transaction as the business decision,
-- relayed to BullMQ by the worker. Survives Redis loss.
CREATE TABLE outbox (
  id               bigserial PRIMARY KEY,
  organization_id  uuid NOT NULL REFERENCES organizations(id),
  topic            text NOT NULL,
  payload          jsonb NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  relayed_at       timestamptz
);
CREATE INDEX outbox_pending_idx ON outbox (id) WHERE relayed_at IS NULL;

-- ───────────────────────── roles & grants ─────────────────────────
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'signal_app') THEN
    CREATE ROLE signal_app LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
END $$;

-- The schema owner may SET ROLE signal_app (used by withTenant for system jobs and seeding).
DO $$
BEGIN
  IF current_user <> 'signal_app' THEN
    EXECUTE format('GRANT signal_app TO %I', current_user);
  END IF;
EXCEPTION WHEN insufficient_privilege OR duplicate_object THEN NULL;
END $$;

GRANT USAGE ON SCHEMA public TO signal_app;
GRANT SELECT ON groups, engagement_rulesets TO signal_app;
GRANT SELECT, UPDATE ON organizations TO signal_app;
GRANT SELECT, INSERT, UPDATE ON users, memberships, sessions TO signal_app;
GRANT SELECT, INSERT ON login_attempts TO signal_app;
GRANT SELECT, INSERT ON audit_log TO signal_app;   -- no UPDATE/DELETE: append-only
GRANT SELECT, INSERT, UPDATE, DELETE ON contacts, suppressions, sending_domains, mailboxes,
  deliverability_alerts, templates, campaigns, links, messages, inbound_events,
  rollup_campaign_daily, outbox TO signal_app;
GRANT SELECT, INSERT ON raw_events, event_classifications TO signal_app;  -- append-only
GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO signal_app;

-- ───────────────────────── row level security ─────────────────────────
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'contacts', 'sending_domains', 'mailboxes', 'deliverability_alerts', 'templates', 'campaigns',
    'links', 'messages', 'inbound_events', 'raw_events', 'event_classifications',
    'rollup_campaign_daily', 'outbox'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING (organization_id = ANY (app_org_ids())) '
      'WITH CHECK (organization_id = ANY (app_org_ids()))', t);
  END LOOP;
END $$;

-- Organizations: visible only if in scope. RLS is enabled but not FORCED so the two
-- SECURITY DEFINER functions below (owned by the migration owner) can resolve access.
ALTER TABLE organizations ENABLE ROW LEVEL SECURITY;
CREATE POLICY org_visible ON organizations USING (id = ANY (app_org_ids()));

-- Which organizations may this user act on? Group admins/analysts: every business in their group.
CREATE OR REPLACE FUNCTION auth_org_ids(p_user uuid) RETURNS uuid[]
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT COALESCE(array_agg(o.id ORDER BY o.name), '{}'::uuid[])
  FROM users u
  JOIN organizations o ON o.group_id = u.group_id
  WHERE u.id = p_user
    AND u.disabled_at IS NULL
    AND (u.group_role IS NOT NULL
         OR EXISTS (SELECT 1 FROM memberships m WHERE m.user_id = u.id AND m.organization_id = o.id))
$$;

-- Directory of businesses in the user's group (id, name, colour only) for the business switcher,
-- so a business user can see that other businesses exist without seeing any of their data.
CREATE OR REPLACE FUNCTION group_directory(p_user uuid)
RETURNS TABLE (id uuid, slug text, name text, color text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT o.id, o.slug, o.name, o.color
  FROM organizations o JOIN users u ON u.group_id = o.group_id
  WHERE u.id = p_user AND u.disabled_at IS NULL
  ORDER BY o.name
$$;

REVOKE ALL ON FUNCTION auth_org_ids(uuid), group_directory(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth_org_ids(uuid), group_directory(uuid) TO signal_app;

-- Suppressions: business rows in scope, plus group-wide rows for the actor's group.
ALTER TABLE suppressions ENABLE ROW LEVEL SECURITY;
ALTER TABLE suppressions FORCE ROW LEVEL SECURITY;
CREATE POLICY suppression_scope ON suppressions
  USING (organization_id = ANY (app_org_ids()) OR (organization_id IS NULL AND group_id = app_group_id()))
  WITH CHECK (organization_id = ANY (app_org_ids()) OR (organization_id IS NULL AND group_id = app_group_id()));

-- Audit log: readable within scope; group-level rows only within the actor's group.
ALTER TABLE audit_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_log FORCE ROW LEVEL SECURITY;
CREATE POLICY audit_scope ON audit_log
  USING (organization_id = ANY (app_org_ids()) OR (organization_id IS NULL AND group_id = app_group_id()))
  WITH CHECK (group_id = app_group_id() AND (organization_id IS NULL OR organization_id = ANY (app_org_ids())));

INSERT INTO engagement_rulesets (version, description, is_current)
VALUES (1, 'Initial rules: scanner networks, bursts, honeypot, timing, proxies, MPP', true);
