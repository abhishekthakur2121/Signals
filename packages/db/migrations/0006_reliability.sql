-- Reliability: idempotent sending, stuck-claim recovery and manual retry of failed sends.
--
-- A worker claims a queued message with one conditional UPDATE (status 'queued' -> 'dispatching')
-- that stamps its own claim_token. Only the holder of that token may hand the message to the mail
-- server or record the result, so two workers can never send the same message.
--
--   handed_off_at   set (and committed) just before the mail server is contacted. A claim that
--                   times out WITHOUT it never reached the mail server and is safely re-queued; one
--                   that times out WITH it may have been sent, so it becomes 'unknown' and is not
--                   re-sent automatically.
--   retry_count     how many times someone pressed "Retry" on the Failed sends page.
--   retried_at      when that last happened.

ALTER TABLE messages
  ADD COLUMN claim_token   uuid,
  ADD COLUMN handed_off_at timestamptz,
  ADD COLUMN retry_count   int NOT NULL DEFAULT 0,
  ADD COLUMN retried_at    timestamptz;

-- Claims in flight (stuck-claim recovery scans these).
CREATE INDEX messages_inflight_idx ON messages (organization_id, dispatch_started_at) WHERE status = 'dispatching';
-- The Failed sends page.
CREATE INDEX messages_failed_idx ON messages (organization_id, created_at DESC) WHERE status IN ('failed', 'unknown');
-- Outbox rows that gave up after their last attempt (inline mode marks them relayed with an error).
CREATE INDEX outbox_dead_idx ON outbox (organization_id, id) WHERE relayed_at IS NOT NULL AND last_error IS NOT NULL;

-- Messages already mid-send when this migration runs may have reached the mail server: treat them
-- as handed off, so recovery marks them 'unknown' instead of re-queueing them. RLS is forced on
-- messages, so scope this transaction to every business first.
SELECT set_config('app.org_ids', COALESCE((SELECT array_agg(id)::text FROM organizations), '{}'), true);
UPDATE messages SET handed_off_at = COALESCE(dispatch_started_at, now()) WHERE status = 'dispatching';
SELECT set_config('app.org_ids', '', true);
