import { sql } from 'drizzle-orm';
import { mailboxLimitToday } from './deliverability/ops';
import { emailHash } from './email';
import { rowsOf, type Tx } from './tenant';

export type EligibilityResult =
  | { ok: true }
  | {
      ok: false;
      reason:
        | 'message_not_found'
        | 'already_processed'
        | 'contact_status'
        | 'suppressed'
        | 'no_lawful_basis'
        | 'recipient_type_unknown'
        | 'business_archived'
        | 'campaign_not_active'
        | 'mailbox_not_active'
        | 'daily_limit_reached'
        | 'workflow_not_active';
      detail?: string;
    };

interface Row {
  status: string;
  contact_status: string;
  email: string;
  recipient_type: string;
  lawful_basis: string | null;
  campaign_status: string | null;
  mailbox_id: string | null;
  mailbox_status: string | null;
  daily_limit: number | null;
  warmup_start_date: string | null;
  warmup_start_volume: number | null;
  warmup_growth_pct: string | number | null;
  warmup_target: number | null;
  group_id: string;
  organization_id: string;
  archived: boolean;
  wf_status: string | null;
  wf_enrollment_status: string | null;
}

/**
 * Pre-send gate. Must run inside the same transaction that moves the message to 'dispatching',
 * with the message row locked (FOR UPDATE), so an unsubscribe committed a millisecond earlier
 * is always seen. Workflows and campaigns cannot bypass it: the dispatcher is the only caller.
 */
export async function checkEligibility(tx: Tx, messageId: string): Promise<EligibilityResult> {
  const rows = rowsOf<Row>(await tx.execute(sql`
    SELECT m.status, c.status AS contact_status, c.email, c.recipient_type, c.lawful_basis,
           cp.status AS campaign_status, m.mailbox_id, mb.status AS mailbox_status, mb.daily_limit,
           mb.warmup_start_date::text AS warmup_start_date, mb.warmup_start_volume, mb.warmup_growth_pct, mb.warmup_target,
           o.group_id, m.organization_id, o.archived_at IS NOT NULL AS archived, cw.status AS wf_status, ce.status AS wf_enrollment_status
    FROM messages m
    JOIN contacts c ON c.organization_id = m.organization_id AND c.id = m.contact_id
    JOIN organizations o ON o.id = m.organization_id
    LEFT JOIN campaigns cp ON cp.organization_id = m.organization_id AND cp.id = m.campaign_id
    LEFT JOIN mailboxes mb ON mb.organization_id = m.organization_id AND mb.id = m.mailbox_id
    LEFT JOIN custom_workflows cw ON cw.organization_id = m.organization_id AND cw.id = m.custom_workflow_id
    LEFT JOIN custom_workflow_enrollments ce ON ce.organization_id = m.organization_id AND ce.id = m.wf_enrollment_id
    WHERE m.id = ${messageId}
    FOR UPDATE OF m
  `));
  const r = rows[0];
  if (!r) return { ok: false, reason: 'message_not_found' };
  if (r.status !== 'queued' && r.status !== 'unknown') return { ok: false, reason: 'already_processed' };
  // Archived businesses never send (the worker also skips them); the message waits, it is not blocked.
  if (r.archived) return { ok: false, reason: 'business_archived' };
  if (r.contact_status !== 'active') return { ok: false, reason: 'contact_status', detail: r.contact_status };

  const hash = emailHash(r.email);
  const sup = rowsOf<{ reason: string }>(await tx.execute(sql`
    SELECT reason FROM suppressions
    WHERE email_hash = ${hash}
      AND (organization_id = ${r.organization_id} OR (organization_id IS NULL AND group_id = ${r.group_id}))
    LIMIT 1
  `));
  if (sup[0]) return { ok: false, reason: 'suppressed', detail: sup[0].reason };

  // PECR: unknown recipient type is blocked from marketing by default; every send needs a lawful basis.
  if (r.recipient_type === 'unknown') return { ok: false, reason: 'recipient_type_unknown' };
  if (!r.lawful_basis) return { ok: false, reason: 'no_lawful_basis' };
  if (r.recipient_type === 'individual' && r.lawful_basis !== 'consent' && r.lawful_basis !== 'soft_opt_in') {
    return { ok: false, reason: 'no_lawful_basis', detail: 'individual subscribers need consent or soft opt-in' };
  }

  // Custom workflow emails: the person must still be in the workflow (not unenrolled, exited or past
  // the goal) and the workflow must be on. Paused = wait (the dispatcher defers it), archived = blocked.
  if (r.wf_enrollment_status !== null && ['exited', 'goal_met', 'failed'].includes(r.wf_enrollment_status)) {
    return { ok: false, reason: 'workflow_not_active', detail: `enrollment ${r.wf_enrollment_status}` };
  }
  if (r.wf_status !== null && r.wf_status !== 'active') return { ok: false, reason: 'workflow_not_active', detail: r.wf_status };

  if (r.campaign_status !== null && r.campaign_status !== 'sending') {
    return { ok: false, reason: 'campaign_not_active', detail: r.campaign_status };
  }
  if (!r.mailbox_id || r.mailbox_status !== 'active') {
    return { ok: false, reason: 'mailbox_not_active', detail: r.mailbox_status ?? 'none' };
  }
  const sentToday = rowsOf<{ n: number }>(await tx.execute(sql`
    SELECT count(*)::int AS n FROM messages
    WHERE mailbox_id = ${r.mailbox_id} AND status IN ('dispatching', 'accepted', 'unknown')
      AND COALESCE(accepted_at, dispatch_started_at, created_at) >= date_trunc('day', now())
  `));
  // Warm-up: the effective limit is min(daily limit, today's ramp value).
  const limit = r.daily_limit == null ? 0 : mailboxLimitToday({ ...r, daily_limit: r.daily_limit });
  if ((sentToday[0]?.n ?? 0) >= limit) return { ok: false, reason: 'daily_limit_reached' };

  return { ok: true };
}
