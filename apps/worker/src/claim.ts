import { randomUUID } from 'node:crypto';
import { enrollAfterSend, rowsOf, type Tx } from '@signal/db';
import { sql } from 'drizzle-orm';

/**
 * Exactly-once claiming of outgoing messages (see migrations/0006_reliability.sql).
 *
 *   queued --claimMessage--> dispatching --markHandedOff--> (mail server) --> accepted / failed / queued
 *
 * Every step is a single conditional UPDATE ... RETURNING, so it is atomic in PostgreSQL whatever
 * the isolation level: of any number of workers racing for the same message exactly one gets a row
 * back. The winner's claim_token must match at every later step, so a worker whose claim was taken
 * away (recovered after a timeout, or retried from the Failed sends page) cannot send or record.
 */

export const newClaimToken = (): string => randomUUID();

/**
 * Message-ID derived from a row id, so every attempt to send that row carries the same header and a
 * retried SMTP send is the same email (receiving servers and mail clients de-duplicate on it).
 * Campaign messages get theirs when queued (messages.message_id_header); this covers owner alerts.
 */
export function stableMessageId(kind: string, id: string, fromAddress: string): string {
  const domain = /@([A-Za-z0-9.-]+)$/.exec(fromAddress.trim())?.[1]?.toLowerCase() ?? 'signal.invalid';
  return `<${kind}.${id}@${domain}>`;
}

/** queued -> dispatching. True only for the one caller that won the message. */
export async function claimMessage(tx: Tx, orgId: string, messageId: string, token: string, now: Date = new Date()): Promise<boolean> {
  const won = rowsOf(await tx.execute(sql`
    UPDATE messages
    SET status = 'dispatching', claim_token = ${token}, dispatch_started_at = ${now}, handed_off_at = NULL, attempts = attempts + 1
    WHERE organization_id = ${orgId} AND id = ${messageId} AND status = 'queued'
    RETURNING id`));
  return won.length === 1;
}

/**
 * Recorded (and committed) immediately before the mail server is contacted. True only while the
 * caller still holds the claim and has not handed the message off before.
 */
export async function markHandedOff(tx: Tx, orgId: string, messageId: string, token: string): Promise<boolean> {
  const ok = rowsOf(await tx.execute(sql`
    UPDATE messages SET handed_off_at = now()
    WHERE organization_id = ${orgId} AND id = ${messageId} AND status = 'dispatching'
      AND claim_token = ${token} AND handed_off_at IS NULL
    RETURNING id`));
  return ok.length === 1;
}

/**
 * Locks the message for recording the mail server's answer. True if the caller still holds the
 * claim (the message may have become 'unknown' meanwhile: the real answer then wins).
 */
export async function holdsClaim(tx: Tx, orgId: string, messageId: string, token: string): Promise<boolean> {
  const r = rowsOf(await tx.execute(sql`
    SELECT 1 FROM messages
    WHERE organization_id = ${orgId} AND id = ${messageId} AND claim_token = ${token} AND status IN ('dispatching', 'unknown')
    FOR UPDATE`));
  return r.length === 1;
}

/** Gives back claims that were never handed to the mail server (for example on shutdown). */
export async function releaseClaims(tx: Tx, orgId: string, messageIds: string[], token: string): Promise<number> {
  if (messageIds.length === 0) return 0;
  return rowsOf(await tx.execute(sql`
    UPDATE messages SET status = 'queued', claim_token = NULL, dispatch_started_at = NULL, attempts = GREATEST(attempts - 1, 0)
    WHERE organization_id = ${orgId} AND id = ANY (${`{${messageIds.join(',')}}`}::uuid[])
      AND status = 'dispatching' AND claim_token = ${token} AND handed_off_at IS NULL
    RETURNING id`)).length;
}

export interface RecoveryStats { requeued: number; reconciled: number; unknown: number }

/**
 * Stuck claims, older than timeoutMs (the worker died or hung):
 *   - never handed to the mail server  -> back to 'queued' (nothing was sent, so this is safe);
 *   - handed off, and the test inbox has the email -> 'accepted' (capture mode reached the end);
 *   - handed off, no evidence -> 'unknown': maybe sent, so never re-sent automatically. Someone
 *     can retry it from the Failed sends page; it then goes out with the same Message-ID.
 */
export async function recoverStuckClaims(tx: Tx, orgId: string, now: Date, timeoutMs: number): Promise<RecoveryStats> {
  const cutoff = new Date(now.getTime() - timeoutMs);
  const requeued = rowsOf(await tx.execute(sql`
    UPDATE messages SET status = 'queued', claim_token = NULL, dispatch_started_at = NULL,
      last_error = 'Claim expired before sending; re-queued'
    WHERE organization_id = ${orgId} AND status = 'dispatching' AND handed_off_at IS NULL
      AND dispatch_started_at < ${cutoff}::timestamptz
    RETURNING id`)).length;
  const done = rowsOf<{ id: string; accepted_at: string }>(await tx.execute(sql`
    UPDATE messages m SET status = 'accepted', accepted_at = m.handed_off_at, sent_via = 'capture', last_error = NULL
    WHERE m.organization_id = ${orgId} AND m.status = 'dispatching' AND m.handed_off_at < ${cutoff}::timestamptz
      AND EXISTS (SELECT 1 FROM mail_captures c WHERE c.organization_id = m.organization_id AND c.message_id = m.id)
    RETURNING m.id, m.accepted_at`));
  for (const d of done) await enrollAfterSend(tx, orgId, d.id, new Date(d.accepted_at));
  const reconciled = done.length;
  const unknown = rowsOf(await tx.execute(sql`
    UPDATE messages SET status = 'unknown',
      last_error = 'No confirmation from the mail server before a restart; not re-sent automatically'
    WHERE organization_id = ${orgId} AND status = 'dispatching' AND handed_off_at < ${cutoff}::timestamptz
    RETURNING id`)).length;
  return { requeued, reconciled, unknown };
}
