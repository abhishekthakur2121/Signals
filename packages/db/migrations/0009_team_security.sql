-- 0009_team_security: user management (invites, roles, deactivation), two-factor login (TOTP and
-- recovery codes), API keys for the /api/v1 REST API, and outgoing webhooks.
--
-- Auth tables (users, memberships, sessions, MFA) stay outside RLS like 0001: only the auth module
-- reads them. Everything business-owned follows the 0001 isolation model: organization_id on every
-- row, RLS forced, composite (organization_id, id) foreign keys.

-- ───────────────────────── users & memberships ─────────────────────────
ALTER TABLE users
  -- TOTP secret, AES-256-GCM encrypted by the app (MFA_ENCRYPTION_KEY). Set during enrolment;
  -- two-factor is only on once mfa_enabled_at is set (the first code was verified).
  ADD COLUMN mfa_secret_enc  text,
  ADD COLUMN mfa_enabled_at  timestamptz,
  -- Last accepted TOTP time step: a code can never be used twice (replay protection).
  ADD COLUMN mfa_last_step   bigint;

-- Access to one business can be switched off without touching the person's other businesses.
ALTER TABLE memberships
  ADD COLUMN deactivated_at timestamptz,
  ADD COLUMN invited_by     uuid REFERENCES users(id);

-- A deactivated membership no longer grants access.
CREATE OR REPLACE FUNCTION auth_org_ids(p_user uuid) RETURNS uuid[]
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT COALESCE(array_agg(o.id ORDER BY o.name), '{}'::uuid[])
  FROM users u
  JOIN organizations o ON o.group_id = u.group_id
  WHERE u.id = p_user
    AND u.disabled_at IS NULL
    AND (u.group_role IS NOT NULL
         OR EXISTS (SELECT 1 FROM memberships m
                    WHERE m.user_id = u.id AND m.organization_id = o.id AND m.deactivated_at IS NULL))
$$;

-- ───────────────────────── business setting: require 2FA ─────────────────────────
ALTER TABLE organizations ADD COLUMN require_mfa boolean NOT NULL DEFAULT false;

-- Does any business this user can open require two-factor login? (organizations is RLS-protected,
-- and this is needed before a tenant scope exists.)
CREATE OR REPLACE FUNCTION auth_mfa_required(p_user uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT COALESCE(bool_or(o.require_mfa), false)
  FROM organizations o
  WHERE o.id = ANY (auth_org_ids(p_user))
$$;

-- ───────────────────────── two-factor login ─────────────────────────
-- Ten one-time recovery codes per user, stored as SHA-256 (80 random bits each, so a hash is enough).
CREATE TABLE mfa_recovery_codes (
  id          bigserial PRIMARY KEY,
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  code_hash   bytea NOT NULL,
  used_at     timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, code_hash)
);

-- Password accepted, second step pending. The browser holds the raw token in a short-lived cookie;
-- only its SHA-256 is stored. A challenge allows at most 5 code attempts and lasts 5 minutes.
CREATE TABLE mfa_challenges (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  token_hash  bytea NOT NULL UNIQUE,
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  attempts    int NOT NULL DEFAULT 0,
  expires_at  timestamptz NOT NULL,
  used_at     timestamptz,
  ip          inet,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX mfa_challenges_user_idx ON mfa_challenges (user_id);

-- ───────────────────────── invitations ─────────────────────────
-- One-time, 72-hour invitation to a business with a role. Only the SHA-256 of the token is kept.
CREATE TABLE user_invites (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id  uuid NOT NULL REFERENCES organizations(id),
  group_id         uuid NOT NULL REFERENCES groups(id),
  email            text NOT NULL CHECK (length(email) <= 320 AND email ~* '^[^@\s]+@[^@\s]+\.[^@\s]+$'),
  role             text NOT NULL CHECK (role IN ('owner', 'admin', 'analyst', 'member', 'viewer')),
  token_hash       bytea NOT NULL UNIQUE,
  invited_by       uuid REFERENCES users(id),
  expires_at       timestamptz NOT NULL,
  accepted_at      timestamptz,
  accepted_user_id uuid REFERENCES users(id),
  revoked_at       timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, id)
);
CREATE INDEX user_invites_org_idx ON user_invites (organization_id, created_at DESC);

-- The accept page has no session and no business yet: resolve a token to its invitation scope.
CREATE OR REPLACE FUNCTION resolve_invite(p_token_hash bytea)
RETURNS TABLE (invite_id uuid, organization_id uuid, group_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT i.id, i.organization_id, i.group_id FROM user_invites i
  WHERE i.token_hash = p_token_hash AND i.accepted_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > now()
$$;

-- Invitation emails go through the same notification queue (test inbox / SMTP) as owner alerts.
ALTER TABLE notifications DROP CONSTRAINT IF EXISTS notifications_kind_check;
ALTER TABLE notifications ADD CONSTRAINT notifications_kind_check
  CHECK (kind IN ('lead_assigned', 'lead_reply', 'lead_reminder', 'inbound_ack', 'deliverability_alert', 'user_invite'));

-- ───────────────────────── API keys ─────────────────────────
-- Key format: sig_<prefix>_<secret>. prefix is a public lookup handle; only SHA-256(whole key) is stored.
CREATE TABLE api_keys (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id  uuid NOT NULL REFERENCES organizations(id),
  name             text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  prefix           text NOT NULL UNIQUE CHECK (prefix ~ '^[A-Za-z0-9]{12}$'),
  key_hash         bytea NOT NULL,
  scope            text NOT NULL CHECK (scope IN ('read', 'write')),
  created_by       uuid REFERENCES users(id),
  created_at       timestamptz NOT NULL DEFAULT now(),
  last_used_at     timestamptz,
  revoked_at       timestamptz,
  UNIQUE (organization_id, id)
);
CREATE INDEX api_keys_org_idx ON api_keys (organization_id, created_at DESC);

-- Fixed-window request counter per key (rate limiting; works across several app instances).
CREATE TABLE api_rate_windows (
  key_id           uuid NOT NULL REFERENCES api_keys(id) ON DELETE CASCADE,
  organization_id  uuid NOT NULL REFERENCES organizations(id),
  window_start     timestamptz NOT NULL,
  count            int NOT NULL DEFAULT 0,
  PRIMARY KEY (key_id, window_start)
);

-- A request arrives with only the key: find which business it belongs to.
CREATE OR REPLACE FUNCTION resolve_api_key(p_prefix text)
RETURNS TABLE (key_id uuid, organization_id uuid, group_id uuid, key_hash bytea, scope text, org_slug text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT k.id, k.organization_id, o.group_id, k.key_hash, k.scope, o.slug
  FROM api_keys k JOIN organizations o ON o.id = k.organization_id
  WHERE k.prefix = p_prefix AND k.revoked_at IS NULL
$$;

-- ───────────────────────── outgoing webhooks ─────────────────────────
CREATE TABLE webhook_endpoints (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id  uuid NOT NULL REFERENCES organizations(id),
  url              text NOT NULL CHECK (length(url) <= 2000 AND url ~* '^https?://'),
  description      text CHECK (length(description) <= 200),
  events           text[] NOT NULL CHECK (events <@ ARRAY['lead.created', 'lead.hot', 'lead.assigned',
                     'reply.received', 'contact.unsubscribed', 'form.submitted']::text[] AND cardinality(events) > 0),
  -- Signing secret, AES-256-GCM encrypted (the worker needs it back to sign).
  secret_enc       text NOT NULL,
  active           boolean NOT NULL DEFAULT true,
  created_by       uuid REFERENCES users(id),
  created_at       timestamptz NOT NULL DEFAULT now(),
  secret_rotated_at timestamptz,
  UNIQUE (organization_id, id)
);
CREATE INDEX webhook_endpoints_org_idx ON webhook_endpoints (organization_id) WHERE active;

-- One row per (event, endpoint). The worker delivers with retries and exponential backoff.
CREATE TABLE webhook_deliveries (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id  uuid NOT NULL,
  endpoint_id      uuid NOT NULL,
  event_id         uuid NOT NULL,
  event_type       text NOT NULL,
  payload          jsonb NOT NULL,
  status           text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sending', 'delivered', 'failed')),
  attempts         int NOT NULL DEFAULT 0,
  next_attempt_at  timestamptz NOT NULL DEFAULT now(),
  last_attempt_at  timestamptz,
  last_status_code int,
  last_error       text,
  delivered_at     timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (endpoint_id, event_id),
  FOREIGN KEY (organization_id, endpoint_id) REFERENCES webhook_endpoints (organization_id, id) ON DELETE CASCADE
);
CREATE INDEX webhook_deliveries_due_idx ON webhook_deliveries (organization_id, next_attempt_at) WHERE status = 'pending';
CREATE INDEX webhook_deliveries_endpoint_idx ON webhook_deliveries (organization_id, endpoint_id, created_at DESC);

-- Queues one event for every active endpoint of the business subscribed to it. Called by the small
-- triggers below, so events are emitted in the same transaction as the change that caused them.
CREATE OR REPLACE FUNCTION emit_webhook_event(p_org uuid, p_type text, p_data jsonb)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_event uuid;
  v_slug text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM webhook_endpoints WHERE organization_id = p_org AND active AND p_type = ANY (events)) THEN
    RETURN;
  END IF;
  v_event := gen_random_uuid();
  SELECT slug INTO v_slug FROM organizations WHERE id = p_org;
  INSERT INTO webhook_deliveries (organization_id, endpoint_id, event_id, event_type, payload)
  SELECT p_org, e.id, v_event, p_type, jsonb_build_object(
    'id', v_event, 'type', p_type, 'created_at', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'business', jsonb_build_object('id', p_org, 'slug', v_slug), 'data', p_data)
  FROM webhook_endpoints e
  WHERE e.organization_id = p_org AND e.active AND p_type = ANY (e.events);
END $$;

CREATE OR REPLACE FUNCTION webhook_lead_json(p_org uuid, p_lead uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT jsonb_build_object(
    'lead', jsonb_build_object('id', l.id, 'status', l.status, 'score', l.score, 'source', l.source,
      'genuine_clicks', l.genuine_clicks, 'replies', l.replies, 'created_at', l.created_at),
    'contact', jsonb_build_object('id', c.id, 'email', c.email, 'first_name', c.first_name,
      'last_name', c.last_name, 'company', c.company),
    'owner', CASE WHEN lo.id IS NULL THEN NULL ELSE jsonb_build_object('id', lo.id, 'name', lo.name, 'email', lo.email) END)
  FROM leads l
  JOIN contacts c ON c.organization_id = l.organization_id AND c.id = l.contact_id
  LEFT JOIN lead_owners lo ON lo.organization_id = l.organization_id AND lo.id = l.owner_id
  WHERE l.organization_id = p_org AND l.id = p_lead
$$;

-- lead.created (a contact becomes a lead: leaves "warming up"), lead.hot, lead.assigned.
CREATE OR REPLACE FUNCTION leads_webhooks() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_hot int;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM webhook_endpoints WHERE organization_id = NEW.organization_id AND active) THEN
    RETURN NULL;
  END IF;
  SELECT hot_threshold INTO v_hot FROM organizations WHERE id = NEW.organization_id;
  IF NEW.status <> 'engaged' AND (TG_OP = 'INSERT' OR OLD.status = 'engaged') THEN
    PERFORM emit_webhook_event(NEW.organization_id, 'lead.created', webhook_lead_json(NEW.organization_id, NEW.id));
  END IF;
  IF NEW.score >= v_hot AND (TG_OP = 'INSERT' OR OLD.score < v_hot) THEN
    PERFORM emit_webhook_event(NEW.organization_id, 'lead.hot', webhook_lead_json(NEW.organization_id, NEW.id));
  END IF;
  IF NEW.owner_id IS NOT NULL AND (TG_OP = 'INSERT' OR OLD.owner_id IS DISTINCT FROM NEW.owner_id) THEN
    PERFORM emit_webhook_event(NEW.organization_id, 'lead.assigned', webhook_lead_json(NEW.organization_id, NEW.id));
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER leads_webhooks AFTER INSERT OR UPDATE ON leads FOR EACH ROW EXECUTE FUNCTION leads_webhooks();

-- reply.received
CREATE OR REPLACE FUNCTION inbound_events_webhooks() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NEW.type = 'reply' THEN
    PERFORM emit_webhook_event(NEW.organization_id, 'reply.received', (
      SELECT jsonb_build_object(
        'reply', jsonb_build_object('id', NEW.id, 'occurred_at', NEW.occurred_at, 'subject', NEW.data->>'subject',
          'snippet', left(NEW.data->>'snippet', 1000)),
        'message', jsonb_build_object('id', m.id, 'campaign_id', m.campaign_id),
        'contact', jsonb_build_object('id', c.id, 'email', c.email, 'first_name', c.first_name,
          'last_name', c.last_name, 'company', c.company))
      FROM messages m JOIN contacts c ON c.organization_id = m.organization_id AND c.id = m.contact_id
      WHERE m.organization_id = NEW.organization_id AND m.id = NEW.message_id));
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER inbound_events_webhooks AFTER INSERT ON inbound_events FOR EACH ROW EXECUTE FUNCTION inbound_events_webhooks();

-- contact.unsubscribed
CREATE OR REPLACE FUNCTION contacts_webhooks() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NEW.status = 'unsubscribed' AND OLD.status IS DISTINCT FROM 'unsubscribed' THEN
    PERFORM emit_webhook_event(NEW.organization_id, 'contact.unsubscribed', jsonb_build_object(
      'contact', jsonb_build_object('id', NEW.id, 'email', NEW.email, 'first_name', NEW.first_name,
        'last_name', NEW.last_name, 'company', NEW.company)));
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER contacts_webhooks AFTER UPDATE OF status ON contacts FOR EACH ROW EXECUTE FUNCTION contacts_webhooks();

-- form.submitted (recorded on the lead timeline by the website-form workflow)
CREATE OR REPLACE FUNCTION lead_activities_webhooks() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NEW.kind = 'inbound_form' THEN
    PERFORM emit_webhook_event(NEW.organization_id, 'form.submitted',
      jsonb_build_object('form', jsonb_build_object('id', NEW.detail->>'formId', 'name', NEW.detail->>'form'),
        'message', NEW.detail->>'message', 'consent', NEW.detail->'consent', 'submitted_at', NEW.at)
      || COALESCE(webhook_lead_json(NEW.organization_id, NEW.lead_id), '{}'::jsonb));
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER lead_activities_webhooks AFTER INSERT ON lead_activities FOR EACH ROW EXECUTE FUNCTION lead_activities_webhooks();

-- ───────────────────────── audit log screen ─────────────────────────
-- Newest-first keyset pagination per business (WHERE id < cursor ORDER BY id DESC).
CREATE INDEX audit_org_id_idx ON audit_log (organization_id, id DESC);
CREATE INDEX audit_group_id_idx ON audit_log (group_id, id DESC) WHERE organization_id IS NULL;

-- ───────────────────────── grants & RLS ─────────────────────────
REVOKE ALL ON FUNCTION auth_mfa_required(uuid), resolve_invite(bytea), resolve_api_key(text),
  emit_webhook_event(uuid, text, jsonb), webhook_lead_json(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth_mfa_required(uuid), resolve_invite(bytea), resolve_api_key(text) TO signal_app;
-- emit_webhook_event is only called by the triggers above (as the definer), never by the app directly.

GRANT SELECT, INSERT, UPDATE ON mfa_challenges TO signal_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON mfa_recovery_codes TO signal_app;
GRANT SELECT, INSERT, UPDATE ON user_invites, api_keys, webhook_endpoints TO signal_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON api_rate_windows, webhook_deliveries TO signal_app;
GRANT DELETE ON webhook_endpoints TO signal_app;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO signal_app;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['user_invites', 'api_keys', 'api_rate_windows', 'webhook_endpoints', 'webhook_deliveries'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING (organization_id = ANY (app_org_ids())) '
      'WITH CHECK (organization_id = ANY (app_org_ids()))', t);
  END LOOP;
END $$;
