import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { rowsOf, type Tx } from './tenant';

/**
 * Timed prebuilt workflows. When a campaign email is delivered it is enrolled in each active
 * follow-up workflow with a due time. When due, the conditions are checked against GENUINE
 * engagement only (bot clicks count as nothing) and at most one follow-up is queued per email.
 * Follow-ups are ordinary queued messages: they go through the same pre-send check as campaigns.
 */

export const TIMED_WORKFLOWS = ['no_engagement_followup', 'opened_no_click_followup', 'clicked_no_reply_followup'] as const;
export type TimedWorkflow = (typeof TIMED_WORKFLOWS)[number];

const clampHours = (h: unknown, def: number) => {
  const n = Number(h);
  return Number.isFinite(n) ? Math.min(Math.max(Math.round(n), 1), 24 * 60) : def;
};

/** Called when a campaign email is accepted by the provider. Follow-ups never enroll themselves. */
export async function enrollAfterSend(tx: Tx, orgId: string, messageId: string, acceptedAt: Date): Promise<number> {
  const [m] = rowsOf<{ kind: string; contact_id: string; campaign_id: string | null }>(await tx.execute(sql`
    SELECT kind, contact_id, campaign_id FROM messages WHERE organization_id = ${orgId} AND id = ${messageId}`));
  if (!m || m.kind !== 'campaign' || !m.campaign_id) return 0;
  const wfs = rowsOf<{ id: string; key: TimedWorkflow; delay: unknown }>(await tx.execute(sql`
    SELECT id, key, config->'delay_hours' AS delay FROM workflows
    WHERE organization_id = ${orgId} AND is_active AND key IN ('no_engagement_followup', 'opened_no_click_followup', 'clicked_no_reply_followup')`));
  let n = 0;
  for (const w of wfs) {
    const due = new Date(acceptedAt.getTime() + clampHours(w.delay, 72) * 3600_000);
    n += rowsOf(await tx.execute(sql`
      INSERT INTO workflow_enrollments (organization_id, workflow_id, contact_id, message_id, due_at)
      VALUES (${orgId}, ${w.id}, ${m.contact_id}, ${messageId}, ${due})
      ON CONFLICT (workflow_id, message_id) DO NOTHING RETURNING id`)).length;
  }
  return n;
}

interface DueRow {
  id: string; workflow_id: string; contact_id: string; message_id: string; key: TimedWorkflow; is_active: boolean;
  body: string | null; contact_status: string; campaign_id: string | null; campaign_status: string | null;
  mailbox_id: string | null; mailbox_address: string | null;
}

/** Processes due enrollments for one business. Returns how many follow-ups were queued. */
export async function runDueEnrollments(tx: Tx, orgId: string, rulesetVersion: number, now = new Date(), limit = 200): Promise<{ queued: number; skipped: number }> {
  const due = rowsOf<DueRow>(await tx.execute(sql`
    SELECT e.id, e.workflow_id, e.contact_id, e.message_id, w.key, w.is_active, w.config->>'body' AS body,
           c.status AS contact_status, m.campaign_id, cp.status AS campaign_status, m.mailbox_id, mb.address AS mailbox_address
    FROM workflow_enrollments e
    JOIN workflows w ON w.organization_id = e.organization_id AND w.id = e.workflow_id
    JOIN contacts c ON c.organization_id = e.organization_id AND c.id = e.contact_id
    JOIN messages m ON m.organization_id = e.organization_id AND m.id = e.message_id
    LEFT JOIN campaigns cp ON cp.organization_id = m.organization_id AND cp.id = m.campaign_id
    LEFT JOIN mailboxes mb ON mb.organization_id = m.organization_id AND mb.id = m.mailbox_id
    WHERE e.organization_id = ${orgId} AND e.status = 'waiting' AND e.due_at <= ${now}
    ORDER BY e.due_at LIMIT ${limit}
    FOR UPDATE OF e SKIP LOCKED`));
  let queued = 0, skipped = 0;
  const finish = async (id: string, status: 'done' | 'skipped' | 'cancelled', outcome: string) => {
    await tx.execute(sql`UPDATE workflow_enrollments SET status = ${status}, outcome = ${outcome}, finished_at = now() WHERE id = ${id}`);
  };

  for (const e of due) {
    if (!e.is_active) { await finish(e.id, 'skipped', 'workflow switched off'); skipped++; continue; }
    if (e.contact_status !== 'active') { await finish(e.id, 'cancelled', `contact ${e.contact_status}`); skipped++; continue; }
    if (e.campaign_status === 'paused') {
      await tx.execute(sql`UPDATE workflow_enrollments SET due_at = ${new Date(now.getTime() + 3600_000)} WHERE id = ${e.id}`);
      continue;
    }
    if (e.campaign_status !== 'sending') { await finish(e.id, 'cancelled', `campaign ${e.campaign_status ?? 'missing'}`); skipped++; continue; }

    const [sig] = rowsOf<{ genuine_click: boolean; human_open: boolean; replied: boolean; followed_up: boolean; lead_status: string | null }>(await tx.execute(sql`
      SELECT
        EXISTS (SELECT 1 FROM event_classifications ec JOIN raw_events r ON r.id = ec.event_id AND r.occurred_at = ec.occurred_at
                WHERE ec.organization_id = ${orgId} AND ec.message_id = ${e.message_id} AND ec.ruleset_version = ${rulesetVersion}
                  AND ec.class = 'likely_human' AND r.type = 'click') AS genuine_click,
        EXISTS (SELECT 1 FROM event_classifications ec JOIN raw_events r ON r.id = ec.event_id AND r.occurred_at = ec.occurred_at
                WHERE ec.organization_id = ${orgId} AND ec.message_id = ${e.message_id} AND ec.ruleset_version = ${rulesetVersion}
                  AND ec.class = 'likely_human' AND r.type = 'open') AS human_open,
        EXISTS (SELECT 1 FROM inbound_events i JOIN messages mm ON mm.organization_id = i.organization_id AND mm.id = i.message_id
                WHERE i.organization_id = ${orgId} AND mm.contact_id = ${e.contact_id} AND i.type = 'reply'
                  AND (mm.id = ${e.message_id} OR mm.campaign_id = ${e.campaign_id})) AS replied,
        EXISTS (SELECT 1 FROM messages f WHERE f.organization_id = ${orgId} AND f.parent_message_id = ${e.message_id}) AS followed_up,
        (SELECT status FROM leads l WHERE l.organization_id = ${orgId} AND l.contact_id = ${e.contact_id}) AS lead_status`));
    if (!sig) { await finish(e.id, 'skipped', 'no data'); skipped++; continue; }
    if (sig.followed_up) { await finish(e.id, 'skipped', 'already followed up'); skipped++; continue; }
    if (sig.replied) { await finish(e.id, 'skipped', 'replied'); skipped++; continue; }

    let go = false, why = '';
    switch (e.key) {
      case 'no_engagement_followup':
        go = !sig.genuine_click && !sig.human_open; why = go ? 'no genuine engagement' : 'engaged';
        break;
      case 'opened_no_click_followup':
        go = sig.human_open && !sig.genuine_click; why = go ? 'opened, no click' : sig.genuine_click ? 'clicked' : 'not opened by a person';
        break;
      case 'clicked_no_reply_followup':
        go = sig.genuine_click && (sig.lead_status === null || sig.lead_status === 'engaged' || sig.lead_status === 'new');
        why = go ? 'clicked, no reply' : sig.genuine_click ? `lead is ${sig.lead_status}` : 'no genuine click';
        break;
    }
    if (!go || !e.body || !e.mailbox_id) { await finish(e.id, 'skipped', !e.body ? 'no follow-up text' : why); skipped++; continue; }

    const domain = (e.mailbox_address ?? 'signal.invalid').split('@')[1] ?? 'signal.invalid';
    await tx.execute(sql`
      INSERT INTO messages (organization_id, campaign_id, contact_id, mailbox_id, idempotency_key, message_id_header,
                            status, kind, workflow_id, parent_message_id, followup_text)
      VALUES (${orgId}, ${e.campaign_id}, ${e.contact_id}, ${e.mailbox_id}, ${`wf:${e.id}`}, ${`<${randomUUID()}@${domain}>`},
              'queued', 'followup', ${e.workflow_id}, ${e.message_id}, ${e.body.slice(0, 5000)})
      ON CONFLICT (idempotency_key) DO NOTHING`);
    await finish(e.id, 'done', `follow-up queued (${why})`);
    queued++;
  }
  return { queued, skipped };
}

/** A sending campaign is complete once nothing is queued, in flight or waiting on a workflow. */
export async function completeFinishedCampaigns(tx: Tx, orgId: string): Promise<number> {
  return rowsOf(await tx.execute(sql`
    UPDATE campaigns cp SET status = 'completed', completed_at = now()
    WHERE cp.organization_id = ${orgId} AND cp.status = 'sending'
      AND cp.started_at < now() - interval '1 minute'
      AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.organization_id = cp.organization_id AND m.campaign_id = cp.id
                      AND m.status IN ('queued', 'dispatching'))
      AND NOT EXISTS (SELECT 1 FROM workflow_enrollments e JOIN messages m ON m.organization_id = e.organization_id AND m.id = e.message_id
                      WHERE e.organization_id = cp.organization_id AND m.campaign_id = cp.id AND e.status = 'waiting')
    RETURNING cp.id`)).length;
}
