-- 0003: stricter genuine-click detection (ruleset v2) and UK GDPR data-subject tooling.

-- ───────────────────────── genuine clicks ─────────────────────────
-- Whether the click landing page (with the browser check) was served for this request.
ALTER TABLE raw_events ADD COLUMN browser_check_served boolean NOT NULL DEFAULT false;

-- One row per click whose landing-page script reported back. Append-only, like raw_events.
-- Stores no device identifiers: only that the script ran and whether the browser declared automation.
CREATE TABLE click_checks (
  event_id         uuid PRIMARY KEY,
  organization_id  uuid NOT NULL REFERENCES organizations(id),
  automation_flag  boolean NOT NULL,
  checked_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX click_checks_org_idx ON click_checks (organization_id, event_id);
ALTER TABLE click_checks ENABLE ROW LEVEL SECURITY;
ALTER TABLE click_checks FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON click_checks USING (organization_id = ANY (app_org_ids()))
  WITH CHECK (organization_id = ANY (app_org_ids()));
GRANT SELECT, INSERT ON click_checks TO signal_app;

INSERT INTO engagement_rulesets (version, description, is_current)
VALUES (2, 'Strict genuine clicks: landing-page browser check, automation flag, strong evidence required', false);
UPDATE engagement_rulesets SET is_current = false WHERE version = 1;
UPDATE engagement_rulesets SET is_current = true WHERE version = 2;

-- ───────────────────────── UK GDPR ─────────────────────────
-- Data minimisation: IP address, user agent and request headers are only needed to classify
-- events. After this many days they are removed; the classification and counts remain.
ALTER TABLE organizations
  ADD COLUMN network_data_retention_days int NOT NULL DEFAULT 90 CHECK (network_data_retention_days BETWEEN 7 AND 730);

-- Right to erasure (Art. 17). raw_events is append-only for the application role, so erasure
-- goes through this one audited function instead of a general UPDATE grant.
-- Keeps: a suppression entry (SHA-256 of the address) so the person is never emailed again,
-- and anonymous counts. Removes: name, email, company, consent evidence, custom fields, tags,
-- and IP / user agent / headers on every tracking event for the contact.
CREATE OR REPLACE FUNCTION erase_contact(p_org uuid, p_contact uuid)
RETURNS TABLE (events_scrubbed int)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_email text;
  v_group uuid;
  v_n int;
BEGIN
  -- Only within the caller's own tenant scope (set by withTenant).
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

  RETURN QUERY SELECT v_n;
END $$;

-- Storage limitation: strip network identifiers older than each business's retention window.
-- Called by the worker as a system job (no tenant scope needed; it only removes data).
CREATE OR REPLACE FUNCTION scrub_expired_network_data()
RETURNS int
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_n int;
BEGIN
  -- raw_events has FORCE RLS; when the owner is not a superuser, scope this transaction to all businesses.
  PERFORM set_config('app.org_ids', COALESCE((SELECT array_agg(id)::text FROM organizations), '{}'), true);
  UPDATE raw_events e SET ip = NULL, user_agent = NULL, accept_language = NULL, headers = '{}'::jsonb
  FROM organizations o
  WHERE o.id = e.organization_id
    AND e.occurred_at < now() - make_interval(days => o.network_data_retention_days)
    AND (e.ip IS NOT NULL OR e.user_agent IS NOT NULL OR e.headers <> '{}'::jsonb);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_n;
END $$;

REVOKE ALL ON FUNCTION erase_contact(uuid, uuid), scrub_expired_network_data() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION erase_contact(uuid, uuid), scrub_expired_network_data() TO signal_app;
