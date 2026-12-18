'use server';

import {
  activateWorkflow, cloneWithNewIds, countAudience, emptyDefinition, enrollContact, loadWorkflow, normalizeEmail, parseAudience,
  parseDefinition, parseMeta, publishPending, reviewWorkflow, rowsOf, sampleAudience, unenroll, withTenant, WORKFLOW_TEMPLATES,
  type ReviewIssue, type Tx, type WorkflowDefinition,
} from '@signal/db';
import { sql } from 'drizzle-orm';
import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { audit } from '@/lib/audit';
import { requireActor, tenantContext } from '@/lib/auth/actor';
import { can, resolveScope, type Permission } from '@/lib/auth/permissions';
import { clientIp } from '@/lib/auth/request';
import { reviewContext } from '@/lib/custom-workflows';
import { db } from '@/lib/db';
import { orgAction, str, UUID } from '@/lib/org';

/**
 * Custom workflow actions. Owners and admins ("manage") edit, turn on/off, enroll and unenroll;
 * everybody else can only look. Every change is written to the audit log.
 */

const json = (v: unknown) => (typeof v === 'string' ? JSON.parse(v) : v);

/** For actions called directly from the builder (not form posts): same checks as orgAction, no redirect. */
async function orgCall(biz: string, perm: Permission) {
  const actor = await requireActor();
  const scope = resolveScope(actor, String(biz));
  if (scope.kind !== 'org' || !can(actor, scope.org.id, perm)) return null;
  return { actor, biz: scope.org.slug, org: scope.org, ctx: tenantContext(actor, [scope.org.id]), ip: await clientIp() };
}
type Ok = NonNullable<Awaited<ReturnType<typeof orgCall>>>;

const auditWf = (tx: Tx, a: Pick<Ok, 'actor' | 'org' | 'ip'>, action: string, id: string, metadata: Record<string, unknown> = {}) =>
  audit(tx, { groupId: a.actor.groupId, organizationId: a.org.id, actorUserId: a.actor.userId, action: `custom_workflow.${action}`, entityType: 'custom_workflow', entityId: id, metadata, ip: a.ip });

const defJson = (d: WorkflowDefinition) => ({
  trigger: JSON.stringify(d.trigger), audience: JSON.stringify(d.audience), goal: JSON.stringify(d.goal),
  settings: JSON.stringify(d.settings), steps: JSON.stringify(d.steps),
});

async function firstActiveMailbox(tx: Tx, orgId: string): Promise<string | null> {
  const [m] = rowsOf<{ id: string }>(await tx.execute(sql`
    SELECT id FROM mailboxes WHERE organization_id = ${orgId} ORDER BY (status = 'active') DESC, created_at LIMIT 1`));
  return m?.id ?? null;
}

function withMailbox(d: WorkflowDefinition, mailboxId: string | null): WorkflowDefinition {
  if (!mailboxId) return d;
  return parseDefinition(JSON.parse(JSON.stringify(d).replaceAll('"mailboxId":null', `"mailboxId":"${mailboxId}"`))).def;
}

// ───────────────────────── create / duplicate / status ─────────────────────────

export async function createWorkflowAction(form: FormData) {
  const a = await orgAction(form, 'manage', 'workflows/new');
  const key = str(form, 'template', 60);
  const tpl = WORKFLOW_TEMPLATES.find((t) => t.key === key);
  const meta = parseMeta({ name: str(form, 'name', 120) || tpl?.name || 'Untitled workflow', folder: str(form, 'folder', 60) || tpl?.folder || '', description: tpl?.description ?? '' });
  const id = await withTenant(db(), a.ctx, async (tx) => {
    const d = withMailbox(tpl ? tpl.build() : emptyDefinition(), await firstActiveMailbox(tx, a.org.id));
    const j = defJson(d);
    const [w] = rowsOf<{ id: string }>(await tx.execute(sql`
      INSERT INTO custom_workflows (organization_id, name, description, folder, trigger, audience, goal, settings, steps, template_key, created_by, updated_by)
      VALUES (${a.org.id}, ${meta.name}, ${meta.description}, ${meta.folder}, ${j.trigger}::jsonb, ${j.audience}::jsonb, ${j.goal}::jsonb,
              ${j.settings}::jsonb, ${j.steps}::jsonb, ${tpl?.key ?? null}, ${a.actor.userId}, ${a.actor.userId})
      RETURNING id`));
    await auditWf(tx, a, 'create', w!.id, { name: meta.name, template: tpl?.key ?? 'blank' });
    return w!.id;
  });
  revalidatePath(`/b/${a.biz}/workflows`);
  redirect(`/b/${a.biz}/workflows/${id}?created=1`);
}

export async function duplicateWorkflowAction(form: FormData) {
  const src = str(form, 'workflow');
  const a = await orgAction(form, 'manage', 'workflows');
  if (!UUID.test(src)) redirect(`/b/${a.biz}/workflows`);
  const id = await withTenant(db(), a.ctx, async (tx) => {
    const [w] = rowsOf<{ name: string; description: string; folder: string | null; trigger: unknown; audience: unknown; goal: unknown; settings: unknown; steps: unknown; pending: unknown; template_key: string | null }>(await tx.execute(sql`
      SELECT name, description, folder, trigger, audience, goal, settings, steps, pending, template_key FROM custom_workflows
      WHERE organization_id = ${a.org.id} AND id = ${src}`));
    if (!w) return null;
    const base = json(w.pending) ?? { trigger: json(w.trigger), audience: json(w.audience), goal: json(w.goal), settings: json(w.settings), steps: json(w.steps) };
    const { def } = parseDefinition(base);
    const j = defJson({ ...def, steps: cloneWithNewIds(def.steps) });
    const [n] = rowsOf<{ id: string }>(await tx.execute(sql`
      INSERT INTO custom_workflows (organization_id, name, description, folder, trigger, audience, goal, settings, steps, template_key, created_by, updated_by)
      VALUES (${a.org.id}, ${`Copy of ${w.name}`.slice(0, 120)}, ${w.description}, ${w.folder}, ${j.trigger}::jsonb, ${j.audience}::jsonb, ${j.goal}::jsonb,
              ${j.settings}::jsonb, ${j.steps}::jsonb, ${w.template_key}, ${a.actor.userId}, ${a.actor.userId})
      RETURNING id`));
    await auditWf(tx, a, 'duplicate', n!.id, { from: src });
    return n!.id;
  });
  if (!id) redirect(`/b/${a.biz}/workflows`);
  revalidatePath(`/b/${a.biz}/workflows`);
  redirect(`/b/${a.biz}/workflows/${id}?created=copy`);
}

export async function setWorkflowStatusAction(form: FormData) {
  const id = str(form, 'workflow');
  const back = str(form, 'back', 20) === 'list' ? 'workflows' : `workflows/${id}`;
  const a = await orgAction(form, 'manage', back);
  const op = str(form, 'op', 20);
  if (!UUID.test(id) || !['pause', 'resume', 'archive'].includes(op)) redirect(`/b/${a.biz}/${back}`);
  await withTenant(db(), a.ctx, async (tx) => {
    if (op === 'pause') {
      const r = rowsOf(await tx.execute(sql`
        UPDATE custom_workflows SET status = 'paused', paused_at = now(), updated_by = ${a.actor.userId}
        WHERE organization_id = ${a.org.id} AND id = ${id} AND status = 'active' RETURNING id`));
      if (r.length) await auditWf(tx, a, 'pause', id);
    } else if (op === 'resume') {
      const r = await activateWorkflow(tx, a.org.id, id);
      if (r.ok) await auditWf(tx, a, 'resume', id);
    } else {
      const r = rowsOf(await tx.execute(sql`
        UPDATE custom_workflows SET status = 'archived', archived_at = now(), pending = NULL, updated_by = ${a.actor.userId}
        WHERE organization_id = ${a.org.id} AND id = ${id} AND status <> 'archived' RETURNING id`));
      if (r.length) {
        const out = rowsOf(await tx.execute(sql`
          UPDATE custom_workflow_enrollments SET status = 'exited', exit_reason = 'workflow archived', finished_at = now()
          WHERE organization_id = ${a.org.id} AND workflow_id = ${id} AND status = 'active' RETURNING id`)).length;
        await auditWf(tx, a, 'archive', id, { exited: out });
      }
    }
  });
  revalidatePath(`/b/${a.biz}/workflows`);
  redirect(`/b/${a.biz}/${back}${back.includes('?') ? '&' : '?'}done=${op}`);
}

export async function discardChangesAction(form: FormData) {
  const id = str(form, 'workflow');
  const a = await orgAction(form, 'manage', `workflows/${id}`);
  if (!UUID.test(id)) redirect(`/b/${a.biz}/workflows`);
  await withTenant(db(), a.ctx, async (tx) => {
    const r = rowsOf(await tx.execute(sql`
      UPDATE custom_workflows SET pending = NULL, updated_by = ${a.actor.userId}
      WHERE organization_id = ${a.org.id} AND id = ${id} AND pending IS NOT NULL RETURNING id`));
    if (r.length) await auditWf(tx, a, 'discard', id);
  });
  redirect(`/b/${a.biz}/workflows/${id}?done=discard`);
}

// ───────────────────────── builder: autosave, live count, turn on ─────────────────────────

export type SaveResult = { ok: true; savedAt: string; problems: string[] } | { ok: false; error: string };

/**
 * Autosave from the builder. Drafts are edited in place; active and paused workflows keep running the
 * published version and the edits wait in `pending` until "Publish changes".
 */
export async function autosaveWorkflowAction(biz: string, id: string, payload: { meta: unknown; def: unknown }): Promise<SaveResult> {
  const a = await orgCall(biz, 'manage');
  if (!a) return { ok: false, error: 'Only owners and admins can edit workflows.' };
  if (!UUID.test(String(id))) return { ok: false, error: 'Unknown workflow.' };
  const meta = parseMeta(payload?.meta);
  const { def, problems } = parseDefinition(payload?.def);
  const j = defJson(def);
  const r = await withTenant(db(), a.ctx, async (tx) => {
    const [w] = rowsOf<{ status: string }>(await tx.execute(sql`
      SELECT status FROM custom_workflows WHERE organization_id = ${a.org.id} AND id = ${id} FOR UPDATE`));
    if (!w) return 'missing';
    if (w.status === 'archived') return 'archived';
    if (w.status === 'draft') {
      await tx.execute(sql`
        UPDATE custom_workflows SET name = ${meta.name}, description = ${meta.description}, folder = ${meta.folder},
          trigger = ${j.trigger}::jsonb, audience = ${j.audience}::jsonb, goal = ${j.goal}::jsonb, settings = ${j.settings}::jsonb,
          steps = ${j.steps}::jsonb, updated_by = ${a.actor.userId}
        WHERE organization_id = ${a.org.id} AND id = ${id}`);
    } else {
      await tx.execute(sql`
        UPDATE custom_workflows SET name = ${meta.name}, description = ${meta.description}, folder = ${meta.folder},
          pending = ${JSON.stringify(def)}::jsonb, updated_by = ${a.actor.userId}
        WHERE organization_id = ${a.org.id} AND id = ${id}`);
    }
    // Autosave runs every few seconds while someone edits: one audit entry per editor per 10 minutes.
    const [recent] = rowsOf<{ n: number }>(await tx.execute(sql`
      SELECT count(*)::int AS n FROM audit_log WHERE organization_id = ${a.org.id} AND entity_id = ${id}
        AND action = 'custom_workflow.edit' AND actor_user_id = ${a.actor.userId} AND at > now() - interval '10 minutes'`));
    if (!recent?.n) await auditWf(tx, a, 'edit', id, { status: w.status, steps: def.steps.length });
    return 'ok';
  });
  if (r === 'missing') return { ok: false, error: 'This workflow no longer exists.' };
  if (r === 'archived') return { ok: false, error: 'Archived workflows cannot be edited. Duplicate it instead.' };
  return { ok: true, savedAt: new Date().toISOString(), problems };
}

export type CountResult = { ok: true; count: number; sample: { email: string; name: string | null; company: string | null }[] } | { ok: false };

/** Live "who will enroll" count for the audience filter. */
export async function audienceCountAction(biz: string, audience: unknown): Promise<CountResult> {
  const a = await orgCall(biz, 'view_aggregates');
  if (!a) return { ok: false };
  const aud = parseAudience(audience);
  const showPeople = can(a.actor, a.org.id, 'view_recipients') || can(a.actor, a.org.id, 'work_leads');
  return withTenant(db(), a.ctx, async (tx) => ({
    ok: true as const,
    count: await countAudience(tx, a.org.id, aud),
    sample: showPeople ? (await sampleAudience(tx, a.org.id, aud, 5)).map((s) => ({ email: s.email, name: s.name, company: s.company })) : [],
  }));
}

export type TurnOnResult = { ok: true; message: string } | { ok: false; error: string; issues?: ReviewIssue[] };

/** Saves, runs the review checklist on the server, then turns the workflow on (draft/paused) or publishes the edits (active). */
export async function turnOnWorkflowAction(biz: string, id: string, payload: { meta: unknown; def: unknown }): Promise<TurnOnResult> {
  const saved = await autosaveWorkflowAction(biz, id, payload);
  if (!saved.ok) return { ok: false, error: saved.error };
  const a = (await orgCall(biz, 'manage'))!;
  const { def } = parseDefinition(payload?.def);
  return withTenant(db(), a.ctx, async (tx): Promise<TurnOnResult> => {
    const issues = reviewWorkflow(def, await reviewContext(tx, a.org.id, id));
    if (issues.some((i) => i.level === 'error')) return { ok: false, error: 'Fix the items marked in the checklist first.', issues };
    const [w] = rowsOf<{ status: string; pending: unknown }>(await tx.execute(sql`
      SELECT status, pending FROM custom_workflows WHERE organization_id = ${a.org.id} AND id = ${id}`));
    if (!w) return { ok: false, error: 'This workflow no longer exists.' };
    if (w.pending) {
      await publishPending(tx, a.org.id, id, a.actor.userId);
      await auditWf(tx, a, 'publish', id, { steps: def.steps.length });
    }
    if (w.status === 'draft' || w.status === 'paused') {
      const r = await activateWorkflow(tx, a.org.id, id);
      await auditWf(tx, a, w.status === 'draft' ? 'activate' : 'resume', id, { baseline: r.baseline, trigger: def.trigger.type });
      return { ok: true, message: w.status === 'draft' ? 'The workflow is on. People start enrolling within a minute.' : 'The workflow is running again.' };
    }
    return { ok: true, message: 'Changes published. People already enrolled continue from their current step.' };
  });
}

// ───────────────────────── enroll / unenroll ─────────────────────────

export async function enrollContactsAction(form: FormData) {
  const id = str(form, 'workflow');
  const a = await orgAction(form, 'manage', `workflows/${id}?tab=history`);
  if (!UUID.test(id)) redirect(`/b/${a.biz}/workflows`);
  const raw = String(form.get('emails') ?? '').slice(0, 50_000);
  const emails = [...new Set(raw.split(/[\s,;]+/).map((e) => e.trim()).filter((e) => e.includes('@')).map(normalizeEmail))].slice(0, 500);
  const res = await withTenant(db(), a.ctx, async (tx) => {
    const wf = await loadWorkflow(tx, a.org.id, id);
    if (!wf) return null;
    if (wf.status !== 'active') return { enrolled: 0, skipped: 0, missing: 0, off: true };
    let enrolled = 0, skipped = 0, missing = 0;
    for (const e of emails) {
      const [c] = rowsOf<{ id: string }>(await tx.execute(sql`
        SELECT id FROM contacts WHERE organization_id = ${a.org.id} AND email_normalized = ${e}`));
      if (!c) { missing++; continue; }
      const r = await enrollContact(tx, a.org.id, wf, c.id, 'manual', { skipAudience: true, ignoreReenroll: true, actorUserId: a.actor.userId, detail: { by: a.actor.name } });
      if (r.ok) enrolled++; else skipped++;
    }
    await auditWf(tx, a, 'enroll', id, { requested: emails.length, enrolled, skipped, missing });
    return { enrolled, skipped, missing, off: false };
  });
  if (!res) redirect(`/b/${a.biz}/workflows`);
  redirect(`/b/${a.biz}/workflows/${id}?tab=history&${res.off ? 'error=off' : `enrolled=${res.enrolled}&skipped=${res.skipped}&missing=${res.missing}`}`);
}

export async function unenrollAction(form: FormData) {
  const id = str(form, 'workflow');
  const a = await orgAction(form, 'manage', `workflows/${id}?tab=history`);
  const enrollment = str(form, 'enrollment');
  if (!UUID.test(id) || !UUID.test(enrollment)) redirect(`/b/${a.biz}/workflows`);
  await withTenant(db(), a.ctx, async (tx) => {
    if (await unenroll(tx, a.org.id, enrollment, `unenrolled by ${a.actor.name}`)) await auditWf(tx, a, 'unenroll', id, { enrollment });
  });
  const back = str(form, 'back', 300);
  redirect(back.startsWith(`/b/${a.biz}/`) ? back : `/b/${a.biz}/workflows/${id}?tab=history&done=unenroll`);
}

export async function completeTaskAction(form: FormData) {
  const lead = str(form, 'lead');
  const a = await orgAction(form, 'work_leads', `leads/${lead}`);
  const task = str(form, 'task');
  if (!UUID.test(task) || !UUID.test(lead)) redirect(`/b/${a.biz}/leads`);
  await withTenant(db(), a.ctx, async (tx) => {
    const r = rowsOf(await tx.execute(sql`
      UPDATE workflow_tasks SET status = 'done', done_at = now(), done_by = ${a.actor.userId}
      WHERE organization_id = ${a.org.id} AND id = ${task} AND status = 'open' RETURNING id`));
    if (r.length) await audit(tx, { groupId: a.actor.groupId, organizationId: a.org.id, actorUserId: a.actor.userId, action: 'workflow_task.done', entityType: 'workflow_task', entityId: task, ip: a.ip });
  });
  redirect(`/b/${a.biz}/leads/${lead}?done=task`);
}
