-- 0008_performance: indexes for the hot read and write paths at 100k+ contacts per business.
--
-- Every tenant query also carries the RLS predicate organization_id = ANY (app_org_ids()), so most
-- indexes lead with organization_id. Plain CREATE INDEX IF NOT EXISTS (migrations run inside a
-- transaction, so CONCURRENTLY is not possible). On a large live database, create these by hand
-- with CREATE INDEX CONCURRENTLY first; this migration then finds them and does nothing.
-- raw_events is partitioned by month: indexes are created on the parent, which creates them on
-- every existing partition and on every partition attached later.
--
-- Mirrored by PERFORMANCE_INDEXES in src/schema.ts (test/performance.test.ts checks both agree).

-- ───────────────────────── contacts ─────────────────────────
-- Contacts list, "All" tab: keyset pagination ORDER BY created_at DESC, id DESC.
CREATE INDEX IF NOT EXISTS contacts_org_created_idx ON contacts (organization_id, created_at DESC, id DESC);
-- Contacts list, status tabs (Active, Unsubscribed, ...): same keyset order inside one status, and the
-- capped per-status tab counts. Replaces a sort of the whole status for every page.
CREATE INDEX IF NOT EXISTS contacts_org_status_created_idx ON contacts (organization_id, status, created_at DESC, id DESC);

-- ───────────────────────── leads ─────────────────────────
-- Leads list for one status tab: ORDER BY score DESC, last_activity_at DESC, id DESC (keyset).
CREATE INDEX IF NOT EXISTS leads_org_status_rank_idx ON leads (organization_id, status, score DESC, last_activity_at DESC, id DESC);
-- Leads list, "No owner" filter. Partial: assigned leads (the majority) are not in it.
CREATE INDEX IF NOT EXISTS leads_unassigned_rank_idx ON leads (organization_id, status, score DESC, last_activity_at DESC, id DESC)
  WHERE owner_id IS NULL;
-- Leads by owner and status: the "Mine" filter and the per-owner open/total counts on the setup page.
CREATE INDEX IF NOT EXISTS leads_owner_status_idx ON leads (organization_id, owner_id, status);

-- ───────────────────────── campaigns & reports ─────────────────────────
-- Campaign list: keyset ORDER BY created_at DESC, id DESC (id breaks ties between equal timestamps).
CREATE INDEX IF NOT EXISTS campaigns_org_created_id_idx ON campaigns (organization_id, created_at DESC, id DESC);
-- Links of one campaign: report link table, the dispatcher (renders every email with its links) and
-- the classifier's honeypot lookup. links had no index on campaign_id at all.
CREATE INDEX IF NOT EXISTS links_campaign_idx ON links (organization_id, campaign_id);
-- Report recipient/blocked counts: count(*) FILTER (WHERE status = 'blocked') per campaign, index-only.
CREATE INDEX IF NOT EXISTS messages_campaign_status_idx ON messages (organization_id, campaign_id, status);
-- Overview and report summaries read rollups by business, ruleset and date range; the primary key
-- leads with campaign_id, so a date range over a whole business could not use it.
CREATE INDEX IF NOT EXISTS rollup_org_ruleset_day_idx ON rollup_campaign_daily (organization_id, ruleset_version, day);

-- ───────────────────────── sending ─────────────────────────
-- Dispatcher claim: WHERE organization_id = ? AND status = 'queued' ORDER BY COALESCE(scheduled_for,
-- created_at), id LIMIT n FOR UPDATE SKIP LOCKED. Partial on 'queued' so it stays small: sent mail leaves it.
CREATE INDEX IF NOT EXISTS messages_queued_claim_idx ON messages (organization_id, (COALESCE(scheduled_for, created_at)), id)
  WHERE status = 'queued';
-- Pre-send daily limit, run for every email: count of a mailbox's messages since midnight.
-- Partial on the statuses the check counts; the expression matches the query exactly.
CREATE INDEX IF NOT EXISTS messages_mailbox_day_idx ON messages (mailbox_id, (COALESCE(accepted_at, dispatch_started_at, created_at)))
  WHERE status IN ('dispatching', 'accepted', 'unknown');
-- Overview sending-domain health: messages per mailbox since the start of the date range.
CREATE INDEX IF NOT EXISTS messages_mailbox_created_idx ON messages (mailbox_id, created_at);
-- Suppression check (pre-send, audience preview, campaign start): looked up by email hash for both
-- business-level and group-wide rows. The existing unique indexes are partial and lead with the
-- scope column; one index on the hash serves both branches of the OR with a single probe.
CREATE INDEX IF NOT EXISTS suppressions_hash_idx ON suppressions (email_hash);

-- ───────────────────────── tracking & classification ─────────────────────────
-- Classifier "same IP clicked other emails within 60 s" check, run for every click. Previously a
-- scan of raw_events. Partial: only clicks are compared.
CREATE INDEX IF NOT EXISTS raw_events_click_ip_idx ON raw_events (ip, occurred_at) WHERE type = 'click';
-- Overview click counts by date range, and the worker's sweep of unclassified recent events
-- (WHERE organization_id = ? AND occurred_at BETWEEN ...).
CREATE INDEX IF NOT EXISTS raw_events_org_time_idx ON raw_events (organization_id, occurred_at);
-- Campaign report per-link counts (WHERE e.link_id = l.id). Opens have no link: partial.
CREATE INDEX IF NOT EXISTS raw_events_link_idx ON raw_events (link_id) WHERE link_id IS NOT NULL;

-- ───────────────────────── test inbox ─────────────────────────
-- Test inbox list: keyset ORDER BY created_at DESC, id DESC.
CREATE INDEX IF NOT EXISTS mail_captures_org_created_id_idx ON mail_captures (organization_id, created_at DESC, id DESC);

-- ───────────────────────── search ─────────────────────────
-- Contact and lead search is a substring match (ILIKE '%term%') over email, name and company.
-- A trigram index makes it an index lookup instead of a scan. pg_trgm ships with PostgreSQL
-- (contrib) and is a trusted extension, but some hosts and the in-memory test database (PGlite)
-- do not have it: then search still works, just without the index.
DO $$
BEGIN
  BEGIN
    CREATE EXTENSION IF NOT EXISTS pg_trgm;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'pg_trgm not available (%); contact search will not be indexed', SQLERRM;
  END;
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_trgm') THEN
    -- Must match CONTACT_SEARCH in apps/web/src/lib/contacts.ts exactly, or the planner ignores it.
    EXECUTE 'CREATE INDEX IF NOT EXISTS contacts_search_trgm_idx ON contacts USING gin ('
         || '(email || '' '' || COALESCE(first_name, '''') || '' '' || COALESCE(last_name, '''') || '' '' || COALESCE(company, ''''))'
         || ' gin_trgm_ops)';
  END IF;
END $$;
