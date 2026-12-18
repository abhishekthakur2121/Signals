import { CURRENT_RULESET } from '@signal/engagement';
import { sql } from 'drizzle-orm';
import { rowsOf, type Tx } from '../tenant';

/** Numbers for the workflow list and the Performance tab. Genuine = likely_human only; bot clicks never count. */

export interface WorkflowSummary {
  workflow_id: string; active: number; total: number; goal_met: number; completed: number; exited: number;
  emails_sent: number; last_activity: string | null;
}

export async function workflowSummaries(tx: Tx, orgId: string): Promise<Map<string, WorkflowSummary>> {
  const rows = rowsOf<WorkflowSummary>(await tx.execute(sql`
    SELECT w.id AS workflow_id,
      COALESCE(e.active, 0)::int AS active, COALESCE(e.total, 0)::int AS total, COALESCE(e.goal_met, 0)::int AS goal_met,
      COALESCE(e.completed, 0)::int AS completed, COALESCE(e.exited, 0)::int AS exited,
      COALESCE(m.sent, 0)::int AS emails_sent, GREATEST(e.last_enrolled, r.last_run) AS last_activity
    FROM custom_workflows w
    LEFT JOIN (
      SELECT workflow_id, count(*) FILTER (WHERE status = 'active') AS active, count(*) AS total,
             count(*) FILTER (WHERE status = 'goal_met') AS goal_met, count(*) FILTER (WHERE status = 'completed') AS completed,
             count(*) FILTER (WHERE status IN ('exited', 'failed')) AS exited, max(enrolled_at) AS last_enrolled
      FROM custom_workflow_enrollments WHERE organization_id = ${orgId} GROUP BY workflow_id) e ON e.workflow_id = w.id
    LEFT JOIN (
      SELECT custom_workflow_id, count(*) AS sent FROM messages
      WHERE organization_id = ${orgId} AND kind = 'workflow' AND status = 'accepted' GROUP BY custom_workflow_id) m ON m.custom_workflow_id = w.id
    LEFT JOIN (
      SELECT workflow_id, max(started_at) AS last_run FROM custom_workflow_step_runs WHERE organization_id = ${orgId} GROUP BY workflow_id) r ON r.workflow_id = w.id
    WHERE w.organization_id = ${orgId}`));
  return new Map(rows.map((r) => [r.workflow_id, r]));
}

export interface StepStats {
  step_id: string; entered: number; done: number; waiting: number; skipped: number; yes: number; no: number;
  queued: number; sent: number; blocked: number; genuine_clicks: number; human_opens: number; replies: number;
}

/** Per-step funnel of one workflow. */
export async function workflowStepStats(tx: Tx, orgId: string, workflowId: string, rulesetVersion = CURRENT_RULESET.version): Promise<Map<string, StepStats>> {
  const runs = rowsOf<{ step_id: string; entered: number; done: number; waiting: number; skipped: number; yes: number; no: number }>(await tx.execute(sql`
    SELECT step_id, count(DISTINCT enrollment_id)::int AS entered,
      count(*) FILTER (WHERE status = 'done')::int AS done, count(*) FILTER (WHERE status = 'waiting')::int AS waiting,
      count(*) FILTER (WHERE status IN ('skipped', 'failed'))::int AS skipped,
      count(*) FILTER (WHERE outcome = 'yes')::int AS yes, count(*) FILTER (WHERE outcome = 'no')::int AS no
    FROM custom_workflow_step_runs WHERE organization_id = ${orgId} AND workflow_id = ${workflowId}
    GROUP BY step_id`));
  const mail = rowsOf<{ step_id: string; queued: number; sent: number; blocked: number; genuine_clicks: number; human_opens: number; replies: number }>(await tx.execute(sql`
    SELECT m.wf_step_id AS step_id, count(*)::int AS queued,
      count(*) FILTER (WHERE m.status = 'accepted')::int AS sent,
      count(*) FILTER (WHERE m.status IN ('blocked', 'failed'))::int AS blocked,
      count(*) FILTER (WHERE EXISTS (
        SELECT 1 FROM event_classifications ec JOIN raw_events r ON r.id = ec.event_id AND r.occurred_at = ec.occurred_at
        WHERE ec.organization_id = m.organization_id AND ec.message_id = m.id AND ec.ruleset_version = ${rulesetVersion}
          AND ec.class = 'likely_human' AND r.type = 'click'))::int AS genuine_clicks,
      count(*) FILTER (WHERE EXISTS (
        SELECT 1 FROM event_classifications ec JOIN raw_events r ON r.id = ec.event_id AND r.occurred_at = ec.occurred_at
        WHERE ec.organization_id = m.organization_id AND ec.message_id = m.id AND ec.ruleset_version = ${rulesetVersion}
          AND ec.class = 'likely_human' AND r.type = 'open'))::int AS human_opens,
      count(*) FILTER (WHERE EXISTS (
        SELECT 1 FROM inbound_events i WHERE i.organization_id = m.organization_id AND i.message_id = m.id AND i.type = 'reply'))::int AS replies
    FROM messages m
    WHERE m.organization_id = ${orgId} AND m.custom_workflow_id = ${workflowId} AND m.kind = 'workflow'
    GROUP BY m.wf_step_id`));
  const out = new Map<string, StepStats>();
  const blank = (id: string): StepStats => ({ step_id: id, entered: 0, done: 0, waiting: 0, skipped: 0, yes: 0, no: 0, queued: 0, sent: 0, blocked: 0, genuine_clicks: 0, human_opens: 0, replies: 0 });
  for (const r of runs) out.set(r.step_id, { ...blank(r.step_id), ...r });
  for (const m of mail) out.set(m.step_id, { ...(out.get(m.step_id) ?? blank(m.step_id)), ...m });
  return out;
}
