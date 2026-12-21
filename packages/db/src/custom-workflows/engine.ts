import { randomUUID } from 'node:crypto';
import { CURRENT_RULESET } from '@signal/engagement';
import { sql } from 'drizzle-orm';
import { extractUrls, linkLabel } from '../campaigns';
import { assignOwner } from '../crm';
import { settingsFromRow } from '../deliverability/safety';
import { localTime, nextWindowStart, resolveTimezone, zonedTime } from '../deliverability/sendwindow';
import { rowsOf, type Tx } from '../tenant';
import { contactMatches, audienceWhere } from './audience';
import {
  enterPath, indexSteps, LIMITS, nextAfter, parseDefinition,
  type BranchStep, type Condition, type Goal, type Step, type Trigger, type WorkflowDefinition,
} from './graph';

/**
 * Custom workflow engine. Every function runs inside the caller's withTenant() transaction for ONE
 * business (RLS keeps businesses apart).
 *
 * Idempotency. A step's side effects (queued email, tag, owner, task, notification) are written in
 * the same transaction as its row in custom_workflow_step_runs, whose UNIQUE (enrollment_id, step_id,
 * iteration) key means a step can only ever be recorded once. Each enrollment is processed inside a
 * savepoint with its row locked (FOR UPDATE SKIP LOCKED), so a crash or a second worker either sees
 * the step as done or redoes nothing at all. Workflow emails additionally carry the idempotency key
 * cwf:<enrollment>:<step>:<iteration> on messages (UNIQUE).
 *
 * Emails. A send step only QUEUES a `messages` row (kind 'workflow'). The dispatcher sends it after
 * the same pre-send eligibility check as campaigns: consent, suppression, warm-up, daily limits,
 * send windows, auto-pause and the test allowlist. Nothing here talks to a mail server.
 *
 * Exits. People leave at once when they unsubscribe, bounce, complain, are suppressed or erased
 * (database trigger on contacts.status, migration 0010), when they are unenrolled by hand, when the
 * workflow is archived, and (if set) when they meet the goal.
 *
 * Editing active workflows. Edits are published as a new version; people already enrolled keep
 * their place by step id:
 *   - a step they already passed that changed: nothing happens again (already recorded);
 *   - the step they are waiting on still exists: they continue from it with its NEW settings,
 *     except a delay already counting down, which keeps the time it was going to end;
 *   - the step they are on was deleted: they continue after the last step they completed that still
 *     exists (in its new position); if none of their steps exist any more, they exit with
 *     "step removed from the workflow".
 *   - new steps inserted before their position are not run for them (they are already past it).
 */

export interface EngineEnv {
  /** Web app origin for links in owner alerts. */
  appOrigin: string;
  /** Tracking origin, only used to label the hidden bot-trap link of workflow emails. */
  trackOrigin?: string;
  rulesetVersion?: number;
  now?: Date;
}

export interface LoadedWorkflow {
  id: string; organizationId: string; name: string; status: string; version: number; def: WorkflowDefinition;
}

interface WfRow {
  id: string; organization_id: string; name: string; status: string; version: number;
  trigger: unknown; audience: unknown; goal: unknown; settings: unknown; steps: unknown;
}

const json = (v: unknown) => (typeof v === 'string' ? JSON.parse(v) : v);
function toLoaded(r: WfRow): LoadedWorkflow {
  const { def } = parseDefinition({ trigger: json(r.trigger), audience: json(r.audience), goal: json(r.goal), settings: json(r.settings), steps: json(r.steps) });
  return { id: r.id, organizationId: r.organization_id, name: r.name, status: r.status, version: r.version, def };
}

export async function loadWorkflow(tx: Tx, orgId: string, id: string): Promise<LoadedWorkflow | null> {
  const [r] = rowsOf<WfRow>(await tx.execute(sql`
    SELECT id, organization_id, name, status, version, trigger, audience, goal, settings, steps
    FROM custom_workflows WHERE organization_id = ${orgId} AND id = ${id}`));
  return r ? toLoaded(r) : null;
}

async function activeWorkflows(tx: Tx, orgId: string, triggerType: Trigger['type']): Promise<LoadedWorkflow[]> {
  return rowsOf<WfRow>(await tx.execute(sql`
    SELECT id, organization_id, name, status, version, trigger, audience, goal, settings, steps
    FROM custom_workflows WHERE organization_id = ${orgId} AND status = 'active' AND trigger->>'type' = ${triggerType}
    ORDER BY created_at`)).map(toLoaded);
}

// ───────────────────────── enrollment ─────────────────────────

export type EnrollSource = 'segment' | 'event' | 'manual' | 'workflow';
export type EnrollResult = { ok: true; enrollmentId: string } | { ok: false; reason: string; retryLater?: boolean };

/**
 * Enrolls one contact, applying the workflow's rules: contact must be active, audience filter
 * (unless skipped), exclusions, re-enrollment, goal already met and the daily cap.
 */
export async function enrollContact(tx: Tx, orgId: string, wf: LoadedWorkflow, contactId: string, source: EnrollSource, opts: {
  skipAudience?: boolean; ignoreReenroll?: boolean; actorUserId?: string | null; detail?: Record<string, unknown>; now?: Date;
} = {}): Promise<EnrollResult> {
  const now = opts.now ?? new Date();
  const s = wf.def.settings;
  if (wf.status !== 'active') return { ok: false, reason: 'workflow is not turned on' };
  const [c] = rowsOf<{ status: string; tags: string[] }>(await tx.execute(sql`
    SELECT status, tags FROM contacts WHERE organization_id = ${orgId} AND id = ${contactId}`));
  if (!c) return { ok: false, reason: 'contact not found' };
  if (c.status !== 'active') return { ok: false, reason: `contact is ${c.status}` };
  if (s.excludeTags.some((t) => c.tags.includes(t))) return { ok: false, reason: 'has an excluded tag' };
  if (!opts.skipAudience && !(await contactMatches(tx, orgId, wf.def.audience, contactId))) return { ok: false, reason: 'not in the audience' };

  const excluded = s.excludeWorkflowIds.filter((x) => x !== wf.id);
  if (excluded.length) {
    const [x] = rowsOf<{ n: number }>(await tx.execute(sql`
      SELECT count(*)::int AS n FROM custom_workflow_enrollments
      WHERE organization_id = ${orgId} AND contact_id = ${contactId} AND status = 'active'
        AND workflow_id = ANY (ARRAY[${sql.join(excluded.map((v) => sql`${v}`), sql`, `)}]::uuid[])`));
    if ((x?.n ?? 0) > 0) return { ok: false, reason: 'is in an excluded workflow' };
  }
  const [prior] = rowsOf<{ status: string }>(await tx.execute(sql`
    SELECT status FROM custom_workflow_enrollments WHERE organization_id = ${orgId} AND workflow_id = ${wf.id} AND contact_id = ${contactId}
    ORDER BY enrolled_at DESC LIMIT 1`));
  if (prior?.status === 'active') return { ok: false, reason: 'already enrolled' };
  if (prior && !s.reenroll && !opts.ignoreReenroll) return { ok: false, reason: 'already went through (re-enrollment is off)' };
  if (s.unenrollOnGoal && wf.def.goal.kind !== 'none' && (await goalMet(tx, orgId, wf.def.goal, contactId, now))) {
    return { ok: false, reason: 'already meets the goal' };
  }
  if (s.dailyCap !== null) {
    const [n] = rowsOf<{ n: number }>(await tx.execute(sql`
      SELECT count(*)::int AS n FROM custom_workflow_enrollments
      WHERE organization_id = ${orgId} AND workflow_id = ${wf.id} AND enrolled_at >= date_trunc('day', ${now}::timestamptz)`));
    if ((n?.n ?? 0) >= s.dailyCap) return { ok: false, reason: 'daily enrollment limit reached', retryLater: true };
  }
  const [row] = rowsOf<{ id: string }>(await tx.execute(sql`
    INSERT INTO custom_workflow_enrollments (organization_id, workflow_id, contact_id, current_step_id, next_run_at, source,
                                             source_detail, workflow_version, enrolled_by, enrolled_at)
    VALUES (${orgId}, ${wf.id}, ${contactId}, ${wf.def.steps[0]?.id ?? null}, ${now}, ${source},
            ${JSON.stringify(opts.detail ?? {})}::jsonb, ${wf.version}, ${opts.actorUserId ?? null}, ${now})
    ON CONFLICT (workflow_id, contact_id) WHERE status = 'active' DO NOTHING
    RETURNING id`));
  return row ? { ok: true, enrollmentId: row.id } : { ok: false, reason: 'already enrolled' };
}

/** Takes someone out by hand (or for another reason). Their queued workflow emails are blocked at send time. */
export async function unenroll(tx: Tx, orgId: string, enrollmentId: string, reason: string): Promise<boolean> {
  const r = rowsOf(await tx.execute(sql`
    UPDATE custom_workflow_enrollments SET status = 'exited', exit_reason = ${reason.slice(0, 200)}, finished_at = now()
    WHERE organization_id = ${orgId} AND id = ${enrollmentId} AND status = 'active' RETURNING id`));
  return r.length > 0;
}

/** Turns a draft (or paused) workflow on. For an audience trigger that should NOT pick up existing matches, records them as the baseline. */
export async function activateWorkflow(tx: Tx, orgId: string, id: string): Promise<{ ok: boolean; baseline: number }> {
  const [w] = rowsOf<{ status: string; activated_at: string | null; trigger: unknown; audience: unknown }>(await tx.execute(sql`
    SELECT status, activated_at, trigger, audience FROM custom_workflows WHERE organization_id = ${orgId} AND id = ${id} FOR UPDATE`));
  if (!w || (w.status !== 'draft' && w.status !== 'paused')) return { ok: false, baseline: 0 };
  await tx.execute(sql`
    UPDATE custom_workflows SET status = 'active', activated_at = COALESCE(activated_at, now()), paused_at = NULL
    WHERE organization_id = ${orgId} AND id = ${id}`);
  let baseline = 0;
  if (!w.activated_at) baseline = await recordBaseline(tx, orgId, id, json(w.trigger), json(w.audience));
  return { ok: true, baseline };
}

async function recordBaseline(tx: Tx, orgId: string, id: string, triggerRaw: unknown, audienceRaw: unknown): Promise<number> {
  const { def } = parseDefinition({ trigger: triggerRaw, audience: audienceRaw });
  if (def.trigger.type !== 'segment' || def.trigger.enrollExisting) return 0;
  return rowsOf(await tx.execute(sql`
    INSERT INTO custom_workflow_segment_members (organization_id, workflow_id, contact_id, matched)
    SELECT ${orgId}, ${id}, c.id, true FROM contacts c WHERE c.organization_id = ${orgId} AND ${audienceWhere(def.audience)}
    ON CONFLICT (workflow_id, contact_id) DO UPDATE SET matched = true, changed_at = now()
    RETURNING contact_id`)).length;
}

/** Applies unpublished builder edits of an active/paused workflow as a new version. */
export async function publishPending(tx: Tx, orgId: string, id: string, userId: string | null): Promise<boolean> {
  const [w] = rowsOf<{ pending: unknown; trigger: unknown }>(await tx.execute(sql`
    SELECT pending, trigger FROM custom_workflows WHERE organization_id = ${orgId} AND id = ${id} FOR UPDATE`));
  const p = json(w?.pending) as Record<string, unknown> | null;
  if (!w || !p) return false;
  const { def } = parseDefinition(p);
  const oldTrigger = parseDefinition({ trigger: json(w.trigger) }).def.trigger;
  await tx.execute(sql`
    UPDATE custom_workflows SET trigger = ${JSON.stringify(def.trigger)}::jsonb, audience = ${JSON.stringify(def.audience)}::jsonb,
      goal = ${JSON.stringify(def.goal)}::jsonb, settings = ${JSON.stringify(def.settings)}::jsonb, steps = ${JSON.stringify(def.steps)}::jsonb,
      pending = NULL, version = version + 1, updated_by = ${userId}
    WHERE organization_id = ${orgId} AND id = ${id}`);
  // Switching to an audience trigger that should only take new matches: today's matches are the baseline.
  if (def.trigger.type === 'segment' && oldTrigger.type !== 'segment') await recordBaseline(tx, orgId, id, def.trigger, def.audience);
  return true;
}

// ───────────────────────── goals ─────────────────────────

export async function goalMet(tx: Tx, orgId: string, goal: Goal, contactId: string, since: Date): Promise<boolean> {
  switch (goal.kind) {
    case 'none': return false;
    case 'replied': {
      const [r] = rowsOf<{ ok: boolean }>(await tx.execute(sql`
        SELECT EXISTS (SELECT 1 FROM inbound_events i JOIN messages m ON m.organization_id = i.organization_id AND m.id = i.message_id
                       WHERE i.organization_id = ${orgId} AND m.contact_id = ${contactId} AND i.type = 'reply' AND i.occurred_at >= ${since}) AS ok`));
      return !!r?.ok;
    }
    case 'lead_status': {
      if (!goal.statuses.length) return false;
      const [r] = rowsOf<{ ok: boolean }>(await tx.execute(sql`
        SELECT EXISTS (SELECT 1 FROM leads WHERE organization_id = ${orgId} AND contact_id = ${contactId}
                       AND status = ANY (ARRAY[${sql.join(goal.statuses.map((v) => sql`${v}`), sql`, `)}]::text[])) AS ok`));
      return !!r?.ok;
    }
    case 'has_tag': {
      const [r] = rowsOf<{ ok: boolean }>(await tx.execute(sql`
        SELECT EXISTS (SELECT 1 FROM contacts WHERE organization_id = ${orgId} AND id = ${contactId} AND ${goal.tag} = ANY (tags)) AS ok`));
      return !!r?.ok;
    }
  }
}

/** Set-based sweep: everyone currently enrolled who has met their workflow's goal leaves with goal_met. */
export async function sweepGoals(tx: Tx, orgId: string): Promise<number> {
  return rowsOf(await tx.execute(sql`
    UPDATE custom_workflow_enrollments e SET status = 'goal_met', exit_reason = 'met the goal', finished_at = now()
    FROM custom_workflows w
    WHERE e.organization_id = ${orgId} AND e.status = 'active' AND w.organization_id = e.organization_id AND w.id = e.workflow_id
      AND COALESCE((w.settings->>'unenrollOnGoal')::boolean, true)
      AND (
        (w.goal->>'kind' = 'replied' AND EXISTS (
          SELECT 1 FROM inbound_events i JOIN messages m ON m.organization_id = i.organization_id AND m.id = i.message_id
          WHERE i.organization_id = e.organization_id AND m.contact_id = e.contact_id AND i.type = 'reply' AND i.occurred_at >= e.enrolled_at))
        OR (w.goal->>'kind' = 'lead_status' AND EXISTS (
          SELECT 1 FROM leads l WHERE l.organization_id = e.organization_id AND l.contact_id = e.contact_id
            AND l.status IN (SELECT jsonb_array_elements_text(COALESCE(w.goal->'statuses', '[]'::jsonb)))))
        OR (w.goal->>'kind' = 'has_tag' AND EXISTS (
          SELECT 1 FROM contacts c WHERE c.organization_id = e.organization_id AND c.id = e.contact_id AND (w.goal->>'tag') = ANY (c.tags)))
      )
    RETURNING e.id`)).length;
}

// ───────────────────────── triggers ─────────────────────────

/**
 * Audience triggers: enroll contacts that newly match (not matching -> matching), and remember who
 * stopped matching so re-enrollment (if on) happens only when they join again.
 */
export async function scanAudienceTriggers(tx: Tx, orgId: string, env: EngineEnv, perWorkflow = 200): Promise<{ enrolled: number; skipped: number }> {
  const now = env.now ?? new Date();
  let enrolled = 0, skipped = 0;
  for (const wf of await activeWorkflows(tx, orgId, 'segment')) {
    const where = audienceWhere(wf.def.audience);
    await tx.execute(sql`
      UPDATE custom_workflow_segment_members s SET matched = false, changed_at = now()
      WHERE s.organization_id = ${orgId} AND s.workflow_id = ${wf.id} AND s.matched
        AND NOT EXISTS (SELECT 1 FROM contacts c WHERE c.organization_id = ${orgId} AND c.id = s.contact_id AND ${where})`);
    const fresh = rowsOf<{ id: string }>(await tx.execute(sql`
      SELECT c.id FROM contacts c
      WHERE c.organization_id = ${orgId} AND ${where}
        AND NOT EXISTS (SELECT 1 FROM custom_workflow_segment_members s WHERE s.workflow_id = ${wf.id} AND s.contact_id = c.id AND s.matched)
      ORDER BY c.created_at, c.id LIMIT ${perWorkflow}`));
    for (const c of fresh) {
      const r = await enrollContact(tx, orgId, wf, c.id, 'segment', { skipAudience: true, now, detail: { trigger: 'audience' } });
      if (!r.ok && r.retryLater) break; // daily cap: try again tomorrow, leave them unmarked
      await tx.execute(sql`
        INSERT INTO custom_workflow_segment_members (organization_id, workflow_id, contact_id, matched)
        VALUES (${orgId}, ${wf.id}, ${c.id}, true)
        ON CONFLICT (workflow_id, contact_id) DO UPDATE SET matched = true, changed_at = now()`);
      if (r.ok) enrolled++; else skipped++;
    }
  }
  return { enrolled, skipped };
}

function eventMatches(t: Trigger, ev: { type: string; detail: Record<string, unknown> }): boolean {
  if (t.type !== 'event' || t.event !== ev.type) return false;
  if (t.event === 'genuine_click' && t.campaignId && ev.detail.campaignId !== t.campaignId) return false;
  if (t.event === 'lead_status_changed' && t.status && ev.detail.to !== t.status) return false;
  if (t.event === 'tag_added' && t.tag && ev.detail.tag !== t.tag) return false;
  return true;
}

/** Event triggers: consumes the queue filled by the database triggers on CRM tables. */
export async function consumeWorkflowEvents(tx: Tx, orgId: string, env: EngineEnv, limit = 200): Promise<{ events: number; enrolled: number }> {
  const now = env.now ?? new Date();
  const evs = rowsOf<{ id: string; contact_id: string; type: string; detail: unknown }>(await tx.execute(sql`
    SELECT id::text, contact_id, type, detail FROM custom_workflow_events
    WHERE organization_id = ${orgId} AND processed_at IS NULL ORDER BY id LIMIT ${limit} FOR UPDATE SKIP LOCKED`));
  if (!evs.length) return { events: 0, enrolled: 0 };
  const wfs = await activeWorkflows(tx, orgId, 'event');
  let enrolled = 0;
  for (const e of evs) {
    const detail = (json(e.detail) ?? {}) as Record<string, unknown>;
    for (const wf of wfs) {
      if (!eventMatches(wf.def.trigger, { type: e.type, detail })) continue;
      const r = await enrollContact(tx, orgId, wf, e.contact_id, 'event', { now, detail: { event: e.type, ...detail } });
      if (r.ok) enrolled++;
    }
  }
  await tx.execute(sql`
    UPDATE custom_workflow_events SET processed_at = now()
    WHERE organization_id = ${orgId} AND id = ANY (${`{${evs.map((e) => e.id).join(',')}}`}::bigint[])`);
  await tx.execute(sql`
    DELETE FROM custom_workflow_events WHERE organization_id = ${orgId} AND processed_at < now() - interval '7 days'`);
  return { events: evs.length, enrolled };
}

// ───────────────────────── running steps ─────────────────────────

interface DueRow {
  id: string; workflow_id: string; contact_id: string; current_step_id: string | null; iteration: number; enrolled_at: string;
  contact_status: string; contact_tz: string | null; org_tz: string | null;
}

interface Ctx {
  tx: Tx; orgId: string; env: EngineEnv; now: Date; ruleset: number; wf: LoadedWorkflow; e: DueRow; tz: string;
  stats: RunStats;
}

export interface RunStats { processed: number; steps: number; emails: number; completed: number; exited: number; goalMet: number; failed: number }

type StepResult = { next: string | null } | { wait: Date } | { exit: string; status?: 'completed' | 'exited' } | { goto: string };

/** Runs due enrollment steps for one business. */
export async function runWorkflowSteps(tx: Tx, orgId: string, env: EngineEnv, limit = 50): Promise<RunStats> {
  const now = env.now ?? new Date();
  const stats: RunStats = { processed: 0, steps: 0, emails: 0, completed: 0, exited: 0, goalMet: 0, failed: 0 };
  const due = rowsOf<DueRow>(await tx.execute(sql`
    SELECT e.id, e.workflow_id, e.contact_id, e.current_step_id, e.iteration, e.enrolled_at,
           c.status AS contact_status, c.timezone AS contact_tz, ds.timezone AS org_tz
    FROM custom_workflow_enrollments e
    JOIN custom_workflows w ON w.organization_id = e.organization_id AND w.id = e.workflow_id
    JOIN contacts c ON c.organization_id = e.organization_id AND c.id = e.contact_id
    LEFT JOIN deliverability_settings ds ON ds.organization_id = e.organization_id
    WHERE e.organization_id = ${orgId} AND e.status = 'active' AND e.next_run_at <= ${now} AND w.status = 'active'
    ORDER BY e.next_run_at LIMIT ${limit}
    FOR UPDATE OF e SKIP LOCKED`));
  if (!due.length) return stats;
  const cache = new Map<string, LoadedWorkflow | null>();
  for (const e of due) {
    if (!cache.has(e.workflow_id)) cache.set(e.workflow_id, await loadWorkflow(tx, orgId, e.workflow_id));
    const wf = cache.get(e.workflow_id);
    if (!wf) continue;
    stats.processed++;
    const tz = resolveTimezone(e.contact_tz, e.org_tz ?? settingsFromRow(null).timezone);
    const ctx: Ctx = { tx, orgId, env, now, ruleset: env.rulesetVersion ?? CURRENT_RULESET.version, wf, e, tz, stats };
    try {
      // Savepoint: a failing enrollment rolls back only its own partial work.
      await tx.transaction(async (sp) => processEnrollment({ ...ctx, tx: sp }));
    } catch (err) {
      stats.failed++;
      const msg = err instanceof Error ? ((err as { cause?: Error }).cause?.message ?? err.message) : String(err);
      await tx.execute(sql`
        UPDATE custom_workflow_enrollments SET status = 'failed', exit_reason = 'error', last_error = ${msg.slice(0, 500)}, finished_at = now()
        WHERE organization_id = ${orgId} AND id = ${e.id}`);
    }
  }
  return stats;
}

async function finish(c: Ctx, status: 'completed' | 'exited' | 'goal_met', reason: string | null, cur: string | null, iteration: number) {
  await c.tx.execute(sql`
    UPDATE custom_workflow_enrollments SET status = ${status}, exit_reason = ${reason}, finished_at = ${c.now},
      current_step_id = ${cur}, iteration = ${iteration}, last_step_at = ${c.now}
    WHERE organization_id = ${c.orgId} AND id = ${c.e.id}`);
  if (status === 'completed') c.stats.completed++;
  else if (status === 'goal_met') c.stats.goalMet++;
  else c.stats.exited++;
}

async function processEnrollment(c: Ctx): Promise<void> {
  const { e, wf } = c;
  if (e.contact_status !== 'active') return finish(c, 'exited', `contact ${e.contact_status}`, e.current_step_id, e.iteration);
  if (wf.def.settings.unenrollOnGoal && wf.def.goal.kind !== 'none' && (await goalMet(c.tx, c.orgId, wf.def.goal, e.contact_id, new Date(e.enrolled_at)))) {
    return finish(c, 'goal_met', 'met the goal', e.current_step_id, e.iteration);
  }
  const idx = indexSteps(wf.def.steps);
  let cur = e.current_step_id;
  let iteration = e.iteration;

  if (cur && !idx.has(cur)) {
    // The step they were on was deleted in an edit: continue after the last step they did that still exists.
    const runs = rowsOf<{ step_id: string }>(await c.tx.execute(sql`
      SELECT step_id FROM custom_workflow_step_runs WHERE organization_id = ${c.orgId} AND enrollment_id = ${e.id} ORDER BY id DESC`));
    const still = runs.find((r) => idx.has(r.step_id));
    if (still) cur = nextAfter(idx, still.step_id);
    else if (runs.length === 0) cur = wf.def.steps[0]?.id ?? null;
    else return finish(c, 'exited', 'step removed from the workflow', cur, iteration);
  }

  for (let n = 0; n < 40; n++) {
    if (!cur) return finish(c, 'completed', null, null, iteration);
    const pos = idx.get(cur);
    if (!pos) return finish(c, 'exited', 'step removed from the workflow', cur, iteration);
    const r = await runStep(c, pos.step, iteration, idx);
    c.stats.steps++;
    if ('wait' in r) {
      await c.tx.execute(sql`
        UPDATE custom_workflow_enrollments SET current_step_id = ${cur}, iteration = ${iteration}, next_run_at = ${r.wait}, last_step_at = ${c.now}
        WHERE organization_id = ${c.orgId} AND id = ${e.id}`);
      return;
    }
    if ('exit' in r) return finish(c, r.status ?? 'exited', r.exit, cur, iteration);
    if ('goto' in r) {
      iteration++;
      if (iteration > LIMITS.gotoLoops) return finish(c, 'exited', `stopped after ${LIMITS.gotoLoops} loops`, cur, iteration);
      cur = r.goto;
      continue;
    }
    cur = r.next;
  }
  // Long chain of instant steps: carry on next tick.
  await c.tx.execute(sql`
    UPDATE custom_workflow_enrollments SET current_step_id = ${cur}, iteration = ${iteration}, next_run_at = ${c.now}, last_step_at = ${c.now}
    WHERE organization_id = ${c.orgId} AND id = ${e.id}`);
}

interface RunRow { id: string; status: string; outcome: string | null; wait_until: string | null }

async function existingRun(c: Ctx, step: Step, iteration: number): Promise<RunRow | null> {
  const [r] = rowsOf<RunRow>(await c.tx.execute(sql`
    SELECT id::text, status, outcome, wait_until FROM custom_workflow_step_runs
    WHERE organization_id = ${c.orgId} AND enrollment_id = ${c.e.id} AND step_id = ${step.id} AND iteration = ${iteration}`));
  return r ?? null;
}

/** Records the step (the idempotency claim). Returns null if it was already recorded. */
async function claimRun(c: Ctx, step: Step, iteration: number, status: 'done' | 'waiting' | 'skipped', outcome: string | null, extra: { waitUntil?: Date; detail?: Record<string, unknown> } = {}): Promise<string | null> {
  const [r] = rowsOf<{ id: string }>(await c.tx.execute(sql`
    INSERT INTO custom_workflow_step_runs (organization_id, workflow_id, enrollment_id, step_id, step_type, iteration, status, outcome,
                                           detail, wait_until, started_at, finished_at)
    VALUES (${c.orgId}, ${c.wf.id}, ${c.e.id}, ${step.id}, ${step.type}, ${iteration}, ${status}, ${outcome},
            ${JSON.stringify(extra.detail ?? {})}::jsonb, ${extra.waitUntil ?? null}, ${c.now}, ${status === 'waiting' ? null : c.now})
    ON CONFLICT (enrollment_id, step_id, iteration) DO NOTHING
    RETURNING id::text`));
  return r?.id ?? null;
}

const setOutcome = (c: Ctx, runId: string, status: 'done' | 'skipped' | 'failed', outcome: string, extra: { messageId?: string; detail?: Record<string, unknown> } = {}) =>
  c.tx.execute(sql`
    UPDATE custom_workflow_step_runs SET status = ${status}, outcome = ${outcome.slice(0, 200)}, finished_at = ${c.now},
      message_id = COALESCE(${extra.messageId ?? null}::uuid, message_id),
      detail = detail || ${JSON.stringify(extra.detail ?? {})}::jsonb
    WHERE id = ${runId}::bigint`);

async function runStep(c: Ctx, step: Step, iteration: number, idx: ReturnType<typeof indexSteps>): Promise<StepResult> {
  const after = (): StepResult => ({ next: nextAfter(idx, step.id) });
  const prev = await existingRun(c, step, iteration);

  if (step.type === 'delay') {
    if (prev) {
      if (prev.status === 'waiting') {
        const until = prev.wait_until ? new Date(prev.wait_until) : c.now;
        if (until > c.now) return { wait: until };
        await setOutcome(c, prev.id, 'done', 'waited');
      }
      return after();
    }
    const until = delayUntil(step, c.now, c.tz);
    if (until <= c.now) { await claimRun(c, step, iteration, 'done', 'waited'); return after(); }
    await claimRun(c, step, iteration, 'waiting', null, { waitUntil: until });
    return { wait: until };
  }

  if (step.type === 'branch') {
    const path = prev ? (prev.outcome === 'yes' ? 'yes' : 'no') : (await evaluate(c, step.condition)) ? 'yes' : 'no';
    if (!prev) await claimRun(c, step, iteration, 'done', path);
    return { next: enterPath(idx, step as BranchStep, path) };
  }

  if (prev) {
    // Already ran: never repeat its side effects.
    if (step.type === 'goto' && step.target) return { goto: step.target };
    if (step.type === 'exit') return { exit: 'reached an exit step', status: 'completed' };
    return after();
  }

  switch (step.type) {
    case 'send_email': {
      const w = c.wf.def.settings.sendWindow;
      if (w) {
        const next = nextWindowStart(c.now, w, c.tz);
        if (next) return { wait: next }; // outside the sending window: nothing recorded yet
      }
      const runId = await claimRun(c, step, iteration, 'done', 'email queued');
      if (!runId) return after();
      const r = await queueEmail(c, step, iteration);
      await setOutcome(c, runId, r.messageId ? 'done' : 'skipped', r.outcome, r.messageId ? { messageId: r.messageId } : {});
      if (r.messageId) c.stats.emails++;
      return after();
    }
    case 'add_tag': case 'remove_tag': {
      const runId = await claimRun(c, step, iteration, 'done', null);
      if (!runId) return after();
      const changed = rowsOf(await c.tx.execute(step.type === 'add_tag'
        ? sql`UPDATE contacts SET tags = array_append(tags, ${step.tag}) WHERE organization_id = ${c.orgId} AND id = ${c.e.contact_id} AND NOT (${step.tag} = ANY (tags)) RETURNING id`
        : sql`UPDATE contacts SET tags = array_remove(tags, ${step.tag}) WHERE organization_id = ${c.orgId} AND id = ${c.e.contact_id} AND ${step.tag} = ANY (tags) RETURNING id`)).length;
      await setOutcome(c, runId, 'done', changed ? (step.type === 'add_tag' ? `tagged "${step.tag}"` : `removed "${step.tag}"`) : 'no change');
      return after();
    }
    case 'set_lead_status': {
      const runId = await claimRun(c, step, iteration, 'done', null);
      if (!runId) return after();
      const lead = await ensureLead(c);
      const [l] = rowsOf<{ status: string }>(await c.tx.execute(sql`SELECT status FROM leads WHERE organization_id = ${c.orgId} AND id = ${lead} FOR UPDATE`));
      if (l && l.status !== step.status) {
        await c.tx.execute(sql`UPDATE leads SET status = ${step.status} WHERE organization_id = ${c.orgId} AND id = ${lead}`);
        await c.tx.execute(sql`
          INSERT INTO lead_activities (organization_id, lead_id, kind, detail)
          VALUES (${c.orgId}, ${lead}, 'status', ${JSON.stringify({ from: l.status, to: step.status, by: `Workflow: ${c.wf.name}` })}::jsonb)`);
        await setOutcome(c, runId, 'done', `status ${l.status} → ${step.status}`);
      } else await setOutcome(c, runId, 'done', 'no change');
      return after();
    }
    case 'assign_owner': {
      const runId = await claimRun(c, step, iteration, 'done', null);
      if (!runId) return after();
      const lead = await ensureLead(c);
      const [l] = rowsOf<{ owner_id: string | null }>(await c.tx.execute(sql`SELECT owner_id FROM leads WHERE organization_id = ${c.orgId} AND id = ${lead}`));
      if (step.onlyIfUnassigned && l?.owner_id) { await setOutcome(c, runId, 'done', 'already has an owner'); return after(); }
      const owner = await assignOwner(c.tx, c.orgId, lead, `workflow "${c.wf.name}"`, step.mode === 'specific' ? step.ownerId : null);
      await setOutcome(c, runId, owner ? 'done' : 'skipped', owner ? `assigned to ${owner.name}` : 'no active owner available');
      return after();
    }
    case 'notify_owner': {
      const runId = await claimRun(c, step, iteration, 'done', null);
      if (!runId) return after();
      const info = await personInfo(c);
      if (!info.owner_email || !info.lead_id) { await setOutcome(c, runId, 'skipped', 'no owner to notify'); return after(); }
      await queueAlert(c, info, `wf:${runId}`, `[${info.org_name}] ${personName(info)}: ${c.wf.name}`,
        [`Hi ${info.owner_name ?? 'there'},`, '', fill(step.message, info), '', ...personLines(info), '', `Open the lead: ${leadUrl(c, info)}`, '', `Sent by the workflow "${c.wf.name}".`, `Signal · ${info.org_name}`].join('\n'));
      await setOutcome(c, runId, 'done', `notified ${info.owner_name ?? info.owner_email}`);
      return after();
    }
    case 'create_task': {
      const runId = await claimRun(c, step, iteration, 'done', null);
      if (!runId) return after();
      const info = await personInfo(c);
      const due = new Date(c.now.getTime() + step.dueInHours * 3600_000);
      const title = fill(step.title, info).slice(0, 300) || 'Follow up';
      const [t] = rowsOf<{ id: string }>(await c.tx.execute(sql`
        INSERT INTO workflow_tasks (organization_id, contact_id, lead_id, owner_id, workflow_id, enrollment_id, title, due_at)
        VALUES (${c.orgId}, ${c.e.contact_id}, ${info.lead_id}, ${info.owner_id}, ${c.wf.id}, ${c.e.id}, ${title}, ${due})
        RETURNING id`));
      if (info.owner_email && info.lead_id && t) {
        await queueAlert(c, info, `wf-task:${t.id}`, `[${info.org_name}] New task: ${title}`,
          [`Hi ${info.owner_name ?? 'there'},`, '', `New task for you, due ${due.toUTCString()}:`, '', `  ${title}`, '', ...personLines(info), '', `Open the lead: ${leadUrl(c, info)}`, '', `Created by the workflow "${c.wf.name}".`, `Signal · ${info.org_name}`].join('\n'));
      }
      await setOutcome(c, runId, 'done', info.owner_name ? `task for ${info.owner_name}` : 'task created (no owner yet)', { detail: { taskId: t?.id } });
      return after();
    }
    case 'enroll_workflow': {
      const runId = await claimRun(c, step, iteration, 'done', null);
      if (!runId) return after();
      const target = step.workflowId && step.workflowId !== c.wf.id ? await loadWorkflow(c.tx, c.orgId, step.workflowId) : null;
      if (!target) { await setOutcome(c, runId, 'skipped', 'target workflow missing'); return after(); }
      const r = await enrollContact(c.tx, c.orgId, target, c.e.contact_id, 'workflow', { skipAudience: true, now: c.now, detail: { fromWorkflowId: c.wf.id, fromWorkflow: c.wf.name } });
      await setOutcome(c, runId, r.ok ? 'done' : 'skipped', r.ok ? `enrolled in "${target.name}"` : `not enrolled in "${target.name}": ${r.reason}`);
      return after();
    }
    case 'goto': {
      await claimRun(c, step, iteration, 'done', step.target ? `go to ${step.target}` : 'no destination');
      if (!step.target || !idx.has(step.target) || step.target === step.id) return after();
      return { goto: step.target };
    }
    case 'exit':
      await claimRun(c, step, iteration, 'done', 'exit');
      return { exit: 'reached an exit step', status: 'completed' };
  }
  return after();
}

// ───────────────────────── step helpers ─────────────────────────

function delayUntil(step: Extract<Step, { type: 'delay' }>, now: Date, tz: string): Date {
  if (step.mode === 'duration') {
    const mins = Math.min(step.amount * (step.unit === 'days' ? 1440 : step.unit === 'hours' ? 60 : 1), LIMITS.delayMinutes);
    return new Date(now.getTime() + mins * 60_000);
  }
  return nextLocalTime(now, step.days, step.time, tz);
}

/** Next instant after `now` when the contact's wall clock shows `time` on one of `days` (0 = Sunday). */
export function nextLocalTime(now: Date, days: number[], time: string, tz: string): Date {
  const [h, m] = time.split(':').map(Number) as [number, number];
  const l = localTime(now, tz);
  for (let i = 0; i <= 8; i++) {
    const day = new Date(Date.UTC(l.y, l.mo - 1, l.d + i));
    if (days.length && !days.includes(day.getUTCDay())) continue;
    const at = zonedTime(day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate(), h, m, tz);
    if (at.getTime() > now.getTime()) return at;
  }
  return new Date(now.getTime() + 86400_000);
}

async function evaluate(c: Ctx, cond: Condition): Promise<boolean> {
  const { tx, orgId, e } = c;
  switch (cond.kind) {
    case 'clicked': case 'opened': {
      const type = cond.kind === 'clicked' ? 'click' : 'open';
      const [r] = rowsOf<{ ok: boolean }>(await tx.execute(sql`
        SELECT EXISTS (
          SELECT 1 FROM messages m
          JOIN event_classifications ec ON ec.organization_id = m.organization_id AND ec.message_id = m.id
               AND ec.ruleset_version = ${c.ruleset} AND ec.class = 'likely_human'
          JOIN raw_events r ON r.id = ec.event_id AND r.occurred_at = ec.occurred_at AND r.type = ${type}
          LEFT JOIN links l ON l.organization_id = r.organization_id AND l.id = r.link_id
          WHERE m.organization_id = ${orgId} AND m.wf_enrollment_id = ${e.id}
            AND (${cond.stepId}::text IS NULL OR m.wf_step_id = ${cond.stepId})
            AND NOT COALESCE(l.is_honeypot, false)) AS ok`));
      return !!r?.ok;
    }
    case 'replied': return goalMet(tx, orgId, { kind: 'replied' }, e.contact_id, new Date(e.enrolled_at));
    case 'has_tag': return goalMet(tx, orgId, { kind: 'has_tag', tag: cond.tag }, e.contact_id, c.now);
    case 'lead_status': {
      const [r] = rowsOf<{ status: string | null }>(await tx.execute(sql`
        SELECT (SELECT status FROM leads WHERE organization_id = ${orgId} AND contact_id = ${e.contact_id}) AS status`));
      const st = r?.status ?? 'none';
      return (cond.statuses as string[]).includes(st);
    }
    case 'field': {
      const [r] = rowsOf<{ v: string | null }>(await tx.execute(sql`
        SELECT custom_fields->>${cond.field} AS v FROM contacts WHERE organization_id = ${orgId} AND id = ${e.contact_id}`));
      const v = (r?.v ?? '').trim();
      if (cond.op === 'is_set') return v !== '';
      if (cond.op === 'contains') return v.toLowerCase().includes(cond.value.toLowerCase());
      return v.toLowerCase() === cond.value.trim().toLowerCase();
    }
  }
}

async function ensureLead(c: Ctx): Promise<string> {
  await c.tx.execute(sql`
    INSERT INTO leads (organization_id, contact_id, source) VALUES (${c.orgId}, ${c.e.contact_id}, 'manual')
    ON CONFLICT (organization_id, contact_id) DO NOTHING`);
  const [l] = rowsOf<{ id: string }>(await c.tx.execute(sql`SELECT id FROM leads WHERE organization_id = ${c.orgId} AND contact_id = ${c.e.contact_id}`));
  return l!.id;
}

async function ensureWorkflowLinks(c: Ctx, stepId: string, urls: string[]): Promise<void> {
  const have = new Set(rowsOf<{ url: string }>(await c.tx.execute(sql`
    SELECT url FROM links WHERE organization_id = ${c.orgId} AND custom_workflow_id = ${c.wf.id} AND wf_step_id = ${stepId}`)).map((r) => r.url));
  for (const u of urls) {
    if (have.has(u)) continue;
    await c.tx.execute(sql`
      INSERT INTO links (organization_id, custom_workflow_id, wf_step_id, url, label, is_honeypot)
      VALUES (${c.orgId}, ${c.wf.id}, ${stepId}, ${u}, ${linkLabel(u)}, false)`);
  }
  const [hp] = rowsOf<{ id: string }>(await c.tx.execute(sql`
    SELECT id FROM links WHERE organization_id = ${c.orgId} AND custom_workflow_id = ${c.wf.id} AND is_honeypot LIMIT 1`));
  if (!hp) {
    await c.tx.execute(sql`
      INSERT INTO links (organization_id, custom_workflow_id, url, label, is_honeypot)
      VALUES (${c.orgId}, ${c.wf.id}, ${`${(c.env.trackOrigin ?? 'https://signal.invalid').replace(/\/$/, '')}/hp`}, 'Hidden bot trap', true)`);
  }
}

async function queueEmail(c: Ctx, step: Extract<Step, { type: 'send_email' }>, iteration: number): Promise<{ messageId: string | null; outcome: string }> {
  const [mb] = rowsOf<{ id: string; address: string }>(await c.tx.execute(sql`
    SELECT id, address FROM mailboxes WHERE organization_id = ${c.orgId} AND id = ${step.mailboxId}`));
  if (!mb) return { messageId: null, outcome: 'not sent: mailbox missing' };
  let urls: string[];
  let templateId: string | null = null;
  if (step.source === 'template') {
    const [t] = rowsOf<{ id: string; text_body: string | null; html_body: string | null }>(await c.tx.execute(sql`
      SELECT id, text_body, html_body FROM templates WHERE organization_id = ${c.orgId} AND id = ${step.templateId}`));
    if (!t) return { messageId: null, outcome: 'not sent: template missing' };
    templateId = t.id;
    urls = extractUrls(t.text_body, t.html_body);
  } else {
    if (!step.subject.trim() || !step.body.trim()) return { messageId: null, outcome: 'not sent: empty email' };
    urls = extractUrls(step.body, null);
  }
  await ensureWorkflowLinks(c, step.id, urls);
  const domain = mb.address.split('@')[1] ?? 'signal.invalid';
  const [m] = rowsOf<{ id: string }>(await c.tx.execute(sql`
    INSERT INTO messages (organization_id, contact_id, mailbox_id, idempotency_key, message_id_header, status, kind,
                          custom_workflow_id, wf_enrollment_id, wf_step_id, template_id, wf_subject, followup_text)
    VALUES (${c.orgId}, ${c.e.contact_id}, ${mb.id}, ${`cwf:${c.e.id}:${step.id}:${iteration}`}, ${`<${randomUUID()}@${domain}>`}, 'queued', 'workflow',
            ${c.wf.id}, ${c.e.id}, ${step.id}, ${templateId}, ${templateId ? null : step.subject}, ${templateId ? null : step.body})
    ON CONFLICT (idempotency_key) DO NOTHING
    RETURNING id`));
  return m ? { messageId: m.id, outcome: 'email queued' } : { messageId: null, outcome: 'already queued' };
}

interface PersonInfo {
  lead_id: string | null; owner_id: string | null; owner_name: string | null; owner_email: string | null;
  email: string; first_name: string | null; last_name: string | null; company: string | null; org_slug: string; org_name: string;
}

async function personInfo(c: Ctx): Promise<PersonInfo> {
  const [r] = rowsOf<PersonInfo>(await c.tx.execute(sql`
    SELECT l.id AS lead_id, lo.id AS owner_id, lo.name AS owner_name, lo.email AS owner_email,
           ct.email, ct.first_name, ct.last_name, ct.company, o.slug AS org_slug, o.name AS org_name
    FROM contacts ct
    JOIN organizations o ON o.id = ct.organization_id
    LEFT JOIN leads l ON l.organization_id = ct.organization_id AND l.contact_id = ct.id
    LEFT JOIN lead_owners lo ON lo.organization_id = l.organization_id AND lo.id = l.owner_id AND lo.active
    WHERE ct.organization_id = ${c.orgId} AND ct.id = ${c.e.contact_id}`));
  return r!;
}

const personName = (p: PersonInfo) => [p.first_name, p.last_name].filter(Boolean).join(' ') || p.email;
const personLines = (p: PersonInfo) => [`Name:     ${personName(p)}`, `Email:    ${p.email}`, `Company:  ${p.company ?? '-'}`];
const leadUrl = (c: Ctx, p: PersonInfo) => `${c.env.appOrigin.replace(/\/$/, '')}/b/${p.org_slug}/leads/${p.lead_id}`;

const PLACEHOLDER = /\{\{\s*(?:contact\.)?([a-z_]+)\s*(?:\|\s*(?:default:\s*)?(?:"([^"}]*)"|([^}]*?)))?\s*\}\}/gi;
/** Placeholders in owner-facing text (same syntax as emails). */
export function fill(text: string, p: Pick<PersonInfo, 'email' | 'first_name' | 'last_name' | 'company'>): string {
  const values: Record<string, string | null> = {
    first_name: p.first_name, last_name: p.last_name, company: p.company, email: p.email,
    name: [p.first_name, p.last_name].filter(Boolean).join(' ') || null,
  };
  return text.replace(PLACEHOLDER, (_m, key: string, q?: string, bare?: string) => {
    const v = values[key.toLowerCase()];
    return v && v.trim() ? v.trim() : (q ?? bare ?? '').trim();
  });
}

async function queueAlert(c: Ctx, p: PersonInfo, dedupeKey: string, subject: string, body: string): Promise<void> {
  const r = rowsOf(await c.tx.execute(sql`
    INSERT INTO notifications (organization_id, lead_id, kind, to_email, subject, text_body, dedupe_key)
    VALUES (${c.orgId}, ${p.lead_id}, 'workflow_alert', ${p.owner_email}, ${subject.replace(/[\r\n]+/g, ' ').slice(0, 300)}, ${body}, ${dedupeKey})
    ON CONFLICT (organization_id, dedupe_key) DO NOTHING RETURNING id`));
  if (r.length && p.lead_id) {
    await c.tx.execute(sql`
      INSERT INTO lead_activities (organization_id, lead_id, kind, detail)
      VALUES (${c.orgId}, ${p.lead_id}, 'notified', ${JSON.stringify({ to: p.owner_name, kind: 'workflow', workflow: c.wf.name })}::jsonb)`);
  }
}

// ───────────────────────── one tick ─────────────────────────

/** Everything for one business in one call (tests and simple callers). The worker runs the parts in separate transactions. */
export async function runCustomWorkflowsOnce(tx: Tx, orgId: string, env: EngineEnv) {
  const events = await consumeWorkflowEvents(tx, orgId, env);
  const audience = await scanAudienceTriggers(tx, orgId, env);
  const goals = await sweepGoals(tx, orgId);
  const steps = await runWorkflowSteps(tx, orgId, env);
  return { events, audience, goals, steps };
}

