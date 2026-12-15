import { sql } from 'drizzle-orm';
import { rowsOf, type Tx } from './tenant';

/**
 * Failed sends: messages that failed for good ('failed') or whose outcome is unknown after a crash
 * ('unknown'), and outbox jobs that gave up. Used by the "Failed sends" page.
 *
 * Retry only puts the item back in the queue. Nothing is sent from here: the worker runs the full
 * pre-send check again (opt-outs, suppressions, lawful basis, daily limits), and claims the message
 * atomically, so a retry cannot bypass a suppression or send the same message twice at once.
 * The message keeps its Message-ID, so a retried email is the same email to the recipient's server.
 */

export interface FailedMessage {
  id: string;
  status: 'failed' | 'unknown';
  kind: 'campaign' | 'followup';
  email: string;
  campaign_id: string | null;
  campaign_name: string | null;
  campaign_status: string | null;
  subject: string | null;
  last_error: string | null;
  bounce_type: string | null;
  attempts: number;
  retry_count: number;
  created_at: string;
  dispatch_started_at: string | null;
  retryable: boolean;
}

export interface DeadOutboxItem {
  id: string;
  topic: string;
  attempts: number;
  last_error: string | null;
  created_at: string;
  relayed_at: string | null;
}

/** Why a message cannot be retried (null when it can). Hard bounces and cancelled campaigns stay put. */
const NOT_RETRYABLE = sql`(m.bounce_type = 'hard' OR cp.status = 'cancelled')`;

export async function listFailedMessages(tx: Tx, orgId: string, limit = 200): Promise<FailedMessage[]> {
  return rowsOf<FailedMessage>(await tx.execute(sql`
    SELECT m.id, m.status, m.kind, c.email, m.campaign_id, cp.name AS campaign_name, cp.status AS campaign_status,
           COALESCE(m.subject, t.subject) AS subject, m.last_error, m.bounce_type, m.attempts, m.retry_count,
           m.created_at, m.dispatch_started_at,
           NOT COALESCE(${NOT_RETRYABLE}, false) AS retryable
    FROM messages m
    JOIN contacts c ON c.organization_id = m.organization_id AND c.id = m.contact_id
    LEFT JOIN campaigns cp ON cp.organization_id = m.organization_id AND cp.id = m.campaign_id
    LEFT JOIN templates t ON t.organization_id = cp.organization_id AND t.id = cp.template_id
    WHERE m.organization_id = ${orgId} AND m.status IN ('failed', 'unknown')
    ORDER BY COALESCE(m.dispatch_started_at, m.created_at) DESC, m.id
    LIMIT ${limit}`));
}

export async function listDeadOutbox(tx: Tx, orgId: string, limit = 200): Promise<DeadOutboxItem[]> {
  return rowsOf<DeadOutboxItem>(await tx.execute(sql`
    SELECT id::text, topic, attempts, last_error, created_at, relayed_at
    FROM outbox
    WHERE organization_id = ${orgId} AND relayed_at IS NOT NULL AND last_error IS NOT NULL
    ORDER BY id DESC LIMIT ${limit}`));
}

export async function countFailed(tx: Tx, orgId: string): Promise<{ messages: number; outbox: number }> {
  const [r] = rowsOf<{ messages: number; outbox: number }>(await tx.execute(sql`
    SELECT (SELECT count(*)::int FROM messages WHERE organization_id = ${orgId} AND status IN ('failed', 'unknown')) AS messages,
           (SELECT count(*)::int FROM outbox WHERE organization_id = ${orgId} AND relayed_at IS NOT NULL AND last_error IS NOT NULL) AS outbox`));
  return r ?? { messages: 0, outbox: 0 };
}

export interface RetryResult {
  /** Ids put back in the queue. */
  requeued: string[];
  /** Ids asked for that were not retryable (not failed, hard bounce, cancelled campaign, other business). */
  skipped: number;
}

/**
 * Re-queue failed / unknown messages. `ids = 'all'` retries every retryable one in the business.
 * Attempts start again from zero; the claim is cleared so a worker that held the old claim can no
 * longer record a result for it. A finished campaign is reopened so the worker picks the message up
 * (it completes again on its own once the queue is empty). Cancelled campaigns are never reopened.
 */
export async function retryMessages(tx: Tx, orgId: string, ids: string[] | 'all'): Promise<RetryResult> {
  const filter = ids === 'all' ? sql`true` : sql`m.id = ANY (${`{${ids.join(',')}}`}::uuid[])`;
  const requeued = rowsOf<{ id: string; campaign_id: string | null }>(await tx.execute(sql`
    UPDATE messages m SET status = 'queued', attempts = 0, scheduled_for = now(),
      claim_token = NULL, dispatch_started_at = NULL, handed_off_at = NULL,
      retry_count = m.retry_count + 1, retried_at = now()
    FROM messages m0
    LEFT JOIN campaigns cp ON cp.organization_id = m0.organization_id AND cp.id = m0.campaign_id
    WHERE m0.id = m.id AND m.organization_id = ${orgId} AND m.status IN ('failed', 'unknown')
      AND ${filter} AND NOT COALESCE(${NOT_RETRYABLE}, false)
    RETURNING m.id, m.campaign_id`));
  const campaigns = [...new Set(requeued.map((r) => r.campaign_id).filter((c): c is string => !!c))];
  if (campaigns.length) {
    await tx.execute(sql`
      UPDATE campaigns SET status = 'sending', completed_at = NULL
      WHERE organization_id = ${orgId} AND status = 'completed' AND id = ANY (${`{${campaigns.join(',')}}`}::uuid[])`);
  }
  const asked = ids === 'all' ? requeued.length : new Set(ids).size;
  return { requeued: requeued.map((r) => r.id), skipped: Math.max(0, asked - requeued.length) };
}

/** Re-run outbox jobs that gave up. The jobs are idempotent, so running one again is safe. */
export async function retryOutbox(tx: Tx, orgId: string, ids: string[] | 'all'): Promise<RetryResult> {
  const clean = ids === 'all' ? [] : ids.filter((i) => /^\d{1,18}$/.test(i));
  const filter = ids === 'all' ? sql`true` : sql`id = ANY (${`{${clean.join(',') }}`}::bigint[])`;
  const rows = rowsOf<{ id: string }>(await tx.execute(sql`
    UPDATE outbox SET relayed_at = NULL, attempts = 0
    WHERE organization_id = ${orgId} AND relayed_at IS NOT NULL AND last_error IS NOT NULL AND ${filter}
    RETURNING id::text`));
  const asked = ids === 'all' ? rows.length : new Set(ids).size;
  return { requeued: rows.map((r) => r.id), skipped: Math.max(0, asked - rows.length) };
}
