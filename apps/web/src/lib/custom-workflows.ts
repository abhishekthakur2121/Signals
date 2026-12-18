import 'server-only';
import {
  audienceText, countAudience, parseDefinition, parseMeta, rowsOf, triggerText, withTenant, workflowStepStats, workflowSummaries,
  type ReviewContext, type StepStats, type TenantContext, type Tx, type WorkflowDefinition, type WorkflowMeta,
} from '@signal/db';
import { sql } from 'drizzle-orm';
import { db } from './db';

export type WfStatus = 'draft' | 'active' | 'paused' | 'archived';
export const WF_STATUS_LABEL: Record<WfStatus, string> = { draft: 'Draft', active: 'On', paused: 'Paused', archived: 'Archived' };

const json = (v: unknown) => (typeof v === 'string' ? JSON.parse(v) : v);

export interface WorkflowListRow {
  id: string; name: string; description: string; folder: string | null; status: WfStatus; trigger: string; audience: string;
  updatedAt: string; hasPending: boolean; templateKey: string | null;
  active: number; total: number; goalMet: number; completed: number; emailsSent: number; lastActivity: string | null; goalKind: string;
}

export async function listCustomWorkflows(ctx: TenantContext, orgId: string): Promise<WorkflowListRow[]> {
  return withTenant(db(), ctx, async (tx) => {
    const rows = rowsOf<{
      id: string; name: string; description: string; folder: string | null; status: WfStatus; trigger: unknown; audience: unknown; goal: unknown;
      updated_at: string; has_pending: boolean; template_key: string | null;
    }>(await tx.execute(sql`
      SELECT id, name, description, folder, status, trigger, audience, goal, updated_at, pending IS NOT NULL AS has_pending, template_key
      FROM custom_workflows WHERE organization_id = ${orgId} ORDER BY (status = 'archived'), updated_at DESC`));
    const sums = await workflowSummaries(tx, orgId);
    const campaigns = await campaignNames(tx, orgId);
    const owners = await ownerNames(tx, orgId);
    return rows.map((r) => {
      const { def } = parseDefinition({ trigger: json(r.trigger), audience: json(r.audience), goal: json(r.goal) });
      const s = sums.get(r.id);
      return {
        id: r.id, name: r.name, description: r.description, folder: r.folder, status: r.status, updatedAt: r.updated_at,
        hasPending: r.has_pending, templateKey: r.template_key,
        trigger: triggerText(def.trigger, campaigns), audience: audienceText(def.audience, owners), goalKind: def.goal.kind,
        active: s?.active ?? 0, total: s?.total ?? 0, goalMet: s?.goal_met ?? 0, completed: s?.completed ?? 0,
        emailsSent: s?.emails_sent ?? 0, lastActivity: s?.last_activity ?? null,
      };
    });
  });
}

async function campaignNames(tx: Tx, orgId: string): Promise<Map<string, string>> {
  return new Map(rowsOf<{ id: string; name: string }>(await tx.execute(sql`
    SELECT id, name FROM campaigns WHERE organization_id = ${orgId} ORDER BY created_at DESC LIMIT 200`)).map((r) => [r.id, r.name]));
}
async function ownerNames(tx: Tx, orgId: string): Promise<Map<string, string>> {
  return new Map(rowsOf<{ id: string; name: string }>(await tx.execute(sql`
    SELECT id, name FROM lead_owners WHERE organization_id = ${orgId}`)).map((r) => [r.id, r.name]));
}

/** Everything the review checklist needs to know about the business. */
export async function reviewContext(tx: Tx, orgId: string, selfId: string | null): Promise<ReviewContext> {
  return {
    selfId,
    mailboxes: rowsOf<{ id: string; status: string }>(await tx.execute(sql`SELECT id, status FROM mailboxes WHERE organization_id = ${orgId}`)),
    templates: rowsOf<{ id: string }>(await tx.execute(sql`SELECT id FROM templates WHERE organization_id = ${orgId}`)),
    owners: rowsOf<{ id: string; active: boolean }>(await tx.execute(sql`SELECT id, active FROM lead_owners WHERE organization_id = ${orgId}`)),
    workflows: rowsOf<{ id: string; status: string }>(await tx.execute(sql`SELECT id, status FROM custom_workflows WHERE organization_id = ${orgId}`)),
  };
}

export interface BuilderData {
  id: string; status: WfStatus; version: number; hasPending: boolean; meta: WorkflowMeta; def: WorkflowDefinition; liveDef: WorkflowDefinition;
  updatedAt: string; activatedAt: string | null; createdBy: string | null;
  mailboxes: { id: string; address: string; name: string; status: string }[];
  templates: { id: string; name: string; subject: string }[];
  owners: { id: string; name: string; active: boolean }[];
  workflows: { id: string; name: string; status: string }[];
  campaigns: { id: string; name: string }[];
  tags: string[];
  fields: string[];
  timezones: string[];
  audienceCount: number;
  stepStats: Record<string, StepStats>;
  summary: { active: number; total: number; goalMet: number; completed: number; exited: number; emailsSent: number };
}

export async function loadBuilder(ctx: TenantContext, orgId: string, id: string): Promise<BuilderData | null> {
  return withTenant(db(), ctx, async (tx) => {
    const [w] = rowsOf<{
      id: string; name: string; description: string; folder: string | null; status: WfStatus; version: number; trigger: unknown; audience: unknown;
      goal: unknown; settings: unknown; steps: unknown; pending: unknown; updated_at: string; activated_at: string | null; created_by: string | null;
    }>(await tx.execute(sql`
      SELECT w.id, w.name, w.description, w.folder, w.status, w.version, w.trigger, w.audience, w.goal, w.settings, w.steps, w.pending,
             w.updated_at, w.activated_at, u.name AS created_by
      FROM custom_workflows w LEFT JOIN users u ON u.id = w.created_by
      WHERE w.organization_id = ${orgId} AND w.id = ${id}`));
    if (!w) return null;
    const live = parseDefinition({ trigger: json(w.trigger), audience: json(w.audience), goal: json(w.goal), settings: json(w.settings), steps: json(w.steps) }).def;
    const pending = json(w.pending);
    const def = pending ? parseDefinition(pending).def : live;
    const sums = (await workflowSummaries(tx, orgId)).get(id);
    const stats = await workflowStepStats(tx, orgId, id);
    return {
      id: w.id, status: w.status, version: w.version, hasPending: !!pending, meta: parseMeta(w), def, liveDef: live,
      updatedAt: w.updated_at, activatedAt: w.activated_at, createdBy: w.created_by,
      mailboxes: rowsOf<{ id: string; address: string; name: string; status: string }>(await tx.execute(sql`
        SELECT id, address, display_name AS name, status FROM mailboxes WHERE organization_id = ${orgId} ORDER BY address`)),
      templates: rowsOf<{ id: string; name: string; subject: string }>(await tx.execute(sql`
        SELECT id, name, subject FROM templates WHERE organization_id = ${orgId} ORDER BY name`)),
      owners: rowsOf<{ id: string; name: string; active: boolean }>(await tx.execute(sql`
        SELECT id, name, active FROM lead_owners WHERE organization_id = ${orgId} ORDER BY active DESC, name`)),
      workflows: rowsOf<{ id: string; name: string; status: string }>(await tx.execute(sql`
        SELECT id, name, status FROM custom_workflows WHERE organization_id = ${orgId} AND status <> 'archived' ORDER BY name`)),
      campaigns: [...(await campaignNames(tx, orgId))].map(([cid, name]) => ({ id: cid, name })),
      tags: rowsOf<{ t: string }>(await tx.execute(sql`
        SELECT t, count(*) AS n FROM contacts, unnest(tags) AS t WHERE organization_id = ${orgId} GROUP BY t ORDER BY n DESC, t LIMIT 60`)).map((r) => r.t),
      fields: rowsOf<{ k: string }>(await tx.execute(sql`
        SELECT DISTINCT k FROM (SELECT jsonb_object_keys(custom_fields) AS k FROM contacts WHERE organization_id = ${orgId} AND custom_fields <> '{}'::jsonb LIMIT 2000) x ORDER BY k LIMIT 40`)).map((r) => r.k),
      timezones: rowsOf<{ tz: string }>(await tx.execute(sql`
        SELECT DISTINCT timezone AS tz FROM contacts WHERE organization_id = ${orgId} AND timezone IS NOT NULL ORDER BY 1 LIMIT 60`)).map((r) => r.tz),
      audienceCount: await countAudience(tx, orgId, def.audience),
      stepStats: Object.fromEntries(stats),
      summary: {
        active: sums?.active ?? 0, total: sums?.total ?? 0, goalMet: sums?.goal_met ?? 0, completed: sums?.completed ?? 0,
        exited: sums?.exited ?? 0, emailsSent: sums?.emails_sent ?? 0,
      },
    };
  });
}

export interface EnrollmentRow {
  id: string; contactId: string; email: string; name: string | null; company: string | null; status: string; source: string;
  currentStep: string | null; nextRunAt: string; enrolledAt: string; finishedAt: string | null; exitReason: string | null; leadId: string | null;
  lastOutcome: string | null;
}

export async function listEnrollments(ctx: TenantContext, orgId: string, workflowId: string, f: { status?: string; q?: string; limit?: number }): Promise<{ rows: EnrollmentRow[]; counts: Record<string, number> }> {
  const status = f.status && ['active', 'completed', 'goal_met', 'exited', 'failed'].includes(f.status) ? f.status : null;
  const q = f.q?.trim() ? `%${f.q.trim().replace(/[\\%_]/g, (m) => `\\${m}`)}%` : null;
  return withTenant(db(), ctx, async (tx) => {
    const rows = rowsOf<{
      id: string; contact_id: string; email: string; name: string | null; company: string | null; status: string; source: string;
      current_step_id: string | null; next_run_at: string; enrolled_at: string; finished_at: string | null; exit_reason: string | null; lead_id: string | null; last_outcome: string | null;
    }>(await tx.execute(sql`
      SELECT e.id, e.contact_id, c.email, NULLIF(concat_ws(' ', c.first_name, c.last_name), '') AS name, c.company, e.status, e.source,
             e.current_step_id, e.next_run_at, e.enrolled_at, e.finished_at, e.exit_reason, l.id AS lead_id,
             (SELECT r.outcome FROM custom_workflow_step_runs r WHERE r.organization_id = e.organization_id AND r.enrollment_id = e.id AND r.outcome IS NOT NULL ORDER BY r.id DESC LIMIT 1) AS last_outcome
      FROM custom_workflow_enrollments e
      JOIN contacts c ON c.organization_id = e.organization_id AND c.id = e.contact_id
      LEFT JOIN leads l ON l.organization_id = e.organization_id AND l.contact_id = e.contact_id
      WHERE e.organization_id = ${orgId} AND e.workflow_id = ${workflowId}
        AND (${status}::text IS NULL OR e.status = ${status})
        AND (${q}::text IS NULL OR c.email ILIKE ${q} OR concat_ws(' ', c.first_name, c.last_name, c.company) ILIKE ${q})
      ORDER BY e.enrolled_at DESC LIMIT ${f.limit ?? 200}`));
    const counts = rowsOf<{ status: string; n: number }>(await tx.execute(sql`
      SELECT status, count(*)::int AS n FROM custom_workflow_enrollments WHERE organization_id = ${orgId} AND workflow_id = ${workflowId} GROUP BY status`));
    return {
      rows: rows.map((r) => ({
        id: r.id, contactId: r.contact_id, email: r.email, name: r.name, company: r.company, status: r.status, source: r.source,
        currentStep: r.current_step_id, nextRunAt: r.next_run_at, enrolledAt: r.enrolled_at, finishedAt: r.finished_at,
        exitReason: r.exit_reason, leadId: r.lead_id, lastOutcome: r.last_outcome,
      })),
      counts: Object.fromEntries(counts.map((c) => [c.status, c.n])),
    };
  });
}

export interface ContactWorkflowRow {
  enrollmentId: string; workflowId: string; name: string; folder: string | null; status: string; currentStep: string | null;
  nextRunAt: string; enrolledAt: string; exitReason: string | null; steps: unknown;
}

/** Workflows a person is (or was) in, and their open tasks, for the lead page. */
export async function contactWorkflows(ctx: TenantContext, orgId: string, contactId: string) {
  return withTenant(db(), ctx, async (tx) => {
    const enrollments = rowsOf<{
      id: string; workflow_id: string; name: string; folder: string | null; status: string; current_step_id: string | null;
      next_run_at: string; enrolled_at: string; exit_reason: string | null; steps: unknown;
    }>(await tx.execute(sql`
      SELECT e.id, e.workflow_id, w.name, w.folder, e.status, e.current_step_id, e.next_run_at, e.enrolled_at, e.exit_reason, w.steps
      FROM custom_workflow_enrollments e JOIN custom_workflows w ON w.organization_id = e.organization_id AND w.id = e.workflow_id
      WHERE e.organization_id = ${orgId} AND e.contact_id = ${contactId}
      ORDER BY (e.status = 'active') DESC, e.enrolled_at DESC LIMIT 30`));
    const tasks = rowsOf<{ id: string; title: string; due_at: string; status: string; owner: string | null; workflow: string | null; done_at: string | null }>(await tx.execute(sql`
      SELECT t.id, t.title, t.due_at, t.status, lo.name AS owner, w.name AS workflow, t.done_at
      FROM workflow_tasks t
      LEFT JOIN lead_owners lo ON lo.organization_id = t.organization_id AND lo.id = t.owner_id
      LEFT JOIN custom_workflows w ON w.organization_id = t.organization_id AND w.id = t.workflow_id
      WHERE t.organization_id = ${orgId} AND t.contact_id = ${contactId}
      ORDER BY (t.status = 'open') DESC, t.due_at LIMIT 30`));
    return {
      enrollments: enrollments.map((e): ContactWorkflowRow => ({
        enrollmentId: e.id, workflowId: e.workflow_id, name: e.name, folder: e.folder, status: e.status, currentStep: e.current_step_id,
        nextRunAt: e.next_run_at, enrolledAt: e.enrolled_at, exitReason: e.exit_reason, steps: json(e.steps),
      })),
      tasks,
    };
  });
}
