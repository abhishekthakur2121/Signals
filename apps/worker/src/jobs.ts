import { classifyStoredEvent, rebuildCampaignRollups, rowsOf, withTenant, type Db, type TenantContext } from '@signal/db';
import { CURRENT_RULESET } from '@signal/engagement';
import { sql } from 'drizzle-orm';

/**
 * Background job logic, independent of the queue library so it can be tested against a real
 * database. Every job runs inside withTenant() narrowed to a single business.
 */

export type Topic = 'event.classify' | 'contact.unsubscribed' | 'campaign.rollup';
export interface QueuedJob {
  topic: Topic;
  orgId: string;
  payload: Record<string, unknown>;
  /** Stable id: the queue drops duplicates, so a relay retried after a crash cannot double-process. */
  jobId: string;
  delayMs?: number;
}
export type Enqueue = (jobs: QueuedJob[]) => Promise<void>;

const system = (orgId: string): TenantContext => ({ userId: null, groupId: null, orgIds: [orgId] });
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const uuidField = (p: Record<string, unknown>, k: string): string => {
  const v = p[k];
  if (typeof v !== 'string' || !UUID.test(v)) throw new Error(`Invalid payload field ${k}`);
  return v;
};
const ROLLUP_DEBOUNCE_MS = 30_000;
/** Clicks wait briefly so the landing-page browser check (sent within ~1 s) is in before classification. */
export const CLICK_CLASSIFY_DELAY_MS = 20_000;

export async function listOrgIds(db: Db): Promise<string[]> {
  return withTenant(db, { userId: null, groupId: null, orgIds: [] }, async (tx) =>
    rowsOf<{ organization_id: string }>(await tx.execute(sql`SELECT organization_id FROM all_org_scopes()`)).map((r) => r.organization_id));
}

/**
 * Outbox relay. Rows are locked (SKIP LOCKED, so several workers can run), handed to the queue,
 * then marked relayed in the same transaction. If enqueueing fails the transaction rolls back and
 * the rows are retried; if the process dies after enqueueing, the stable jobId stops duplicates.
 */
export async function relayOutbox(db: Db, enqueue: Enqueue, batch = 200): Promise<number> {
  let total = 0;
  for (const orgId of await listOrgIds(db)) {
    total += await withTenant(db, system(orgId), async (tx) => {
      const rows = rowsOf<{ id: string; topic: Topic; payload: Record<string, unknown> }>(await tx.execute(sql`
        SELECT id::text, topic, payload FROM outbox
        WHERE organization_id = ${orgId} AND relayed_at IS NULL
        ORDER BY id LIMIT ${batch} FOR UPDATE SKIP LOCKED`));
      if (rows.length === 0) return 0;
      await enqueue(rows.map((r) => ({
        topic: r.topic, orgId, payload: r.payload, jobId: `outbox-${r.id}`,
        ...(r.topic === 'event.classify' && r.payload.kind === 'click' ? { delayMs: CLICK_CLASSIFY_DELAY_MS } : {}),
      })));
      const ids = rows.map((r) => r.id);
      await tx.execute(sql`UPDATE outbox SET relayed_at = now() WHERE id = ANY(${`{${ids.join(',')}}`}::bigint[])`);
      return rows.length;
    });
  }
  return total;
}

/** Classify one stored event; returns the follow-up rollup job (debounced per campaign). */
export async function runClassify(db: Db, orgId: string, payload: Record<string, unknown>): Promise<QueuedJob | null> {
  const eventId = uuidField(payload, 'eventId');
  const r = await withTenant(db, system(orgId), (tx) => classifyStoredEvent(tx, eventId));
  if (!r?.campaignId) return null;
  return rollupJob(orgId, r.campaignId);
}

export const rollupJob = (orgId: string, campaignId: string): QueuedJob => ({
  topic: 'campaign.rollup', orgId, payload: { campaignId }, jobId: `rollup-${campaignId}`, delayMs: ROLLUP_DEBOUNCE_MS,
});

export async function runRollup(db: Db, orgId: string, payload: Record<string, unknown>): Promise<void> {
  const campaignId = uuidField(payload, 'campaignId');
  await withTenant(db, system(orgId), (tx) => rebuildCampaignRollups(tx, orgId, campaignId, CURRENT_RULESET.version));
}

/**
 * After an unsubscribe, block anything already queued for that contact. The pre-send check would
 * refuse them anyway; this makes the state visible instead of failing at dispatch time.
 */
export async function runUnsubscribed(db: Db, orgId: string, payload: Record<string, unknown>): Promise<number> {
  const contactId = uuidField(payload, 'contactId');
  return withTenant(db, system(orgId), async (tx) =>
    rowsOf(await tx.execute(sql`
      UPDATE messages SET status = 'blocked', blocked_reason = 'unsubscribed'
      WHERE organization_id = ${orgId} AND contact_id = ${contactId} AND status = 'queued'
      RETURNING id`)).length);
}

/**
 * Safety net: classify events whose outbox job was lost or failed permanently. Classification is
 * idempotent, so overlapping with the normal path is harmless. Returns the campaigns touched.
 */
export async function sweepUnclassified(db: Db, olderThanMs = 120_000, limit = 500): Promise<QueuedJob[]> {
  const follow = new Map<string, QueuedJob>();
  const cutoff = new Date(Date.now() - olderThanMs);
  for (const orgId of await listOrgIds(db)) {
    const ids = await withTenant(db, system(orgId), async (tx) =>
      rowsOf<{ id: string }>(await tx.execute(sql`
        SELECT e.id FROM raw_events e
        WHERE e.organization_id = ${orgId} AND e.occurred_at < ${cutoff}::timestamptz
          AND e.occurred_at > ${cutoff}::timestamptz - interval '7 days'
          AND NOT EXISTS (SELECT 1 FROM event_classifications c
                          WHERE c.event_id = e.id AND c.ruleset_version = ${CURRENT_RULESET.version})
        ORDER BY e.occurred_at LIMIT ${limit}`)).map((r) => r.id));
    for (const id of ids) {
      const job = await runClassify(db, orgId, { eventId: id });
      if (job) follow.set(job.jobId, job);
    }
  }
  return [...follow.values()];
}

/** Create raw_events partitions for this month and the next two, ahead of need. */
export async function ensurePartitions(db: Db, now = new Date()): Promise<void> {
  await withTenant(db, { userId: null, groupId: null, orgIds: [] }, async (tx) => {
    for (let i = 0; i < 3; i++) {
      const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + i, 1)).toISOString().slice(0, 10);
      await tx.execute(sql`SELECT ensure_raw_events_partition(${d}::date)`);
    }
  });
}

/** UK GDPR storage limitation: remove IP / user agent / headers past each business's window. */
export async function scrubNetworkData(db: Db): Promise<number> {
  return withTenant(db, { userId: null, groupId: null, orgIds: [] }, async (tx) =>
    rowsOf<{ n: number }>(await tx.execute(sql`SELECT scrub_expired_network_data() AS n`))[0]?.n ?? 0);
}
