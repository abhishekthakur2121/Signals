import { randomUUID } from 'node:crypto';
import type { Classification } from '@signal/engagement';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { leadSignalFromEvent } from '../src/crm';
import { checkEligibility } from '../src/eligibility';
import { countAudience } from '../src/custom-workflows/audience';
import {
  activateWorkflow, consumeWorkflowEvents, enrollContact, loadWorkflow, nextLocalTime, publishPending, runWorkflowSteps,
  scanAudienceTriggers, sweepGoals, unenroll, type EngineEnv,
} from '../src/custom-workflows/engine';
import {
  cloneWithNewIds, flattenSteps, indexSteps, insertStep, moveStep, nextAfter, parseDefinition, removeStep,
  reviewWorkflow, WORKFLOW_TEMPLATES, type Step, type WorkflowDefinition,
} from '../src/custom-workflows/graph';
import { workflowStepStats, workflowSummaries } from '../src/custom-workflows/stats';
import { rowsOf, withTenant, type Tx } from '../src/tenant';
import { asApp, freshDb, pgError } from './helpers';

let env: Awaited<ReturnType<typeof freshDb>>;
const id = () => randomUUID();
const g = id(), a = id(), b = id(), dom = id(), mb = id(), domB = id(), mbB = id(), own1 = id();
const ctxA = { userId: null, groupId: g, orgIds: [a] };
const ctxB = { userId: null, groupId: g, orgIds: [b] };
const inA = <T>(fn: (tx: Tx) => Promise<T>) => withTenant(env.db, ctxA, fn);
const inB = <T>(fn: (tx: Tx) => Promise<T>) => withTenant(env.db, ctxB, fn);
const q = <R>(tx: Tx, s: ReturnType<typeof sql>) => tx.execute(s).then((r) => rowsOf<R>(r));
const human: Classification = { class: 'likely_human', confidence: 0.8, humanScore: 0.8, reasons: [], rulesetVersion: 2 };
const T0 = new Date('2026-03-02T10:00:00Z'); // a Monday, 10:00 in London
const eng = (now: Date = T0): EngineEnv => ({ appOrigin: 'http://app.test', trackOrigin: 'http://t.test', rulesetVersion: 2, now });

let n = 0;
async function contact(org: string, tags: string[] = [], extra: { tz?: string; company?: string; fields?: Record<string, string> } = {}) {
  const cid = id();
  const email = `p${n++}@corp.test`;
  await inOrg(org, (tx) => tx.execute(sql`
    INSERT INTO contacts (id, organization_id, email, email_normalized, first_name, company, recipient_type, lawful_basis, tags, timezone, custom_fields)
    VALUES (${cid}, ${org}, ${email}, ${email}, ${'P' + n}, ${extra.company ?? 'Corp'}, 'corporate', 'legitimate_interests',
            ${`{${tags.join(',')}}`}::text[], ${extra.tz ?? null}, ${JSON.stringify(extra.fields ?? {})}::jsonb)`));
  return cid;
}
const inOrg = <T>(org: string, fn: (tx: Tx) => Promise<T>) => withTenant(env.db, { userId: null, groupId: g, orgIds: [org] }, fn);

function def(steps: Step[], over: Partial<WorkflowDefinition> = {}): WorkflowDefinition {
  return {
    trigger: { type: 'manual' }, audience: { conditions: [] }, goal: { kind: 'none' },
    settings: { reenroll: false, unenrollOnGoal: true, excludeTags: [], excludeWorkflowIds: [], sendWindow: null, dailyCap: null },
    steps, ...over,
  };
}

async function createWf(org: string, d: WorkflowDefinition, status: 'draft' | 'active' = 'active', name = 'WF'): Promise<string> {
  const wid = id();
  await inOrg(org, (tx) => tx.execute(sql`
    INSERT INTO custom_workflows (id, organization_id, name, status, trigger, audience, goal, settings, steps, activated_at)
    VALUES (${wid}, ${org}, ${name}, ${status}, ${JSON.stringify(d.trigger)}::jsonb, ${JSON.stringify(d.audience)}::jsonb,
            ${JSON.stringify(d.goal)}::jsonb, ${JSON.stringify(d.settings)}::jsonb, ${JSON.stringify(d.steps)}::jsonb,
            ${status === 'active' ? T0 : null})`));
  return wid;
}

async function enroll(wid: string, cid: string, now = T0) {
  return inA(async (tx) => enrollContact(tx, a, (await loadWorkflow(tx, a, wid))!, cid, 'manual', { now }));
}
const run = (now = T0) => inA((tx) => runWorkflowSteps(tx, a, eng(now)));
const enrollment = (eid: string) => inA(async (tx) => (await q<{ status: string; current_step_id: string | null; next_run_at: string; exit_reason: string | null }>(tx, sql`
  SELECT status, current_step_id, next_run_at, exit_reason FROM custom_workflow_enrollments WHERE id = ${eid}`))[0]!);
const runsOf = (eid: string) => inA((tx) => q<{ step_id: string; status: string; outcome: string | null }>(tx, sql`
  SELECT step_id, status, outcome FROM custom_workflow_step_runs WHERE enrollment_id = ${eid} ORDER BY id`));
const wfMessages = (eid: string) => inA((tx) => q<{ id: string; status: string; kind: string; idempotency_key: string; wf_step_id: string; wf_subject: string | null }>(tx, sql`
  SELECT id, status, kind, idempotency_key, wf_step_id, wf_subject FROM messages WHERE wf_enrollment_id = ${eid} ORDER BY created_at`));

const send = (sid: string, subject = 'Hello {{first_name}}'): Step =>
  ({ id: sid, type: 'send_email', name: sid, mailboxId: mb, source: 'custom', templateId: null, subject, body: 'Hi {{first_name|there}}, see https://a.example/guide thanks' });

beforeAll(async () => {
  env = await freshDb();
  const p = env.pg;
  await p.query(`INSERT INTO groups (id, name) VALUES ($1,'G')`, [g]);
  await p.query(`INSERT INTO organizations (id, group_id, slug, name) VALUES ($1,$3,'biz-a','A'), ($2,$3,'biz-b','B')`, [a, b, g]);
  await p.query(`INSERT INTO sending_domains (id, organization_id, domain) VALUES ($1,$2,'m.a.test'), ($3,$4,'m.b.test')`, [dom, a, domB, b]);
  await p.query(`INSERT INTO mailboxes (id, organization_id, domain_id, address, display_name, provider, daily_limit) VALUES
                 ($1,$2,$3,'x@m.a.test','Xavier','smtp',500), ($4,$5,$6,'y@m.b.test','Yan','smtp',500)`, [mb, a, dom, mbB, b, domB]);
  await p.query(`INSERT INTO lead_owners (id, organization_id, name, email) VALUES ($1,$2,'Jonathan','jonathan@a.test')`, [own1, a]);
  await asApp(p);
}, 60_000);
afterAll(() => env.pg.close());

// ───────────────────────── pure model ─────────────────────────

describe('workflow graph (pure)', () => {
  const tree: Step[] = [
    { id: 'a', type: 'add_tag', tag: 'x' },
    { id: 'br', type: 'branch', condition: { kind: 'replied' }, yes: [{ id: 'y1', type: 'add_tag', tag: 'y' }], no: [] },
    { id: 'z', type: 'exit' },
  ];
  it('paths merge back after the if/then; empty paths go straight on', () => {
    const idx = indexSteps(tree);
    expect(nextAfter(idx, 'a')).toBe('br');
    expect(nextAfter(idx, 'y1')).toBe('z');
    expect(nextAfter(idx, 'z')).toBeNull();
  });
  it('validates untrusted JSON: drops unknown steps, renames duplicate ids, clamps values', () => {
    const { def: d, problems } = parseDefinition({ steps: [{ id: 'a', type: 'delay', amount: -5 }, { id: 'a', type: 'add_tag', tag: ' Pharmacy  Lead ' }, { type: 'rm -rf' }], trigger: { type: 'nope' } });
    expect(d.steps).toHaveLength(2);
    expect(d.steps[0]).toMatchObject({ type: 'delay', amount: 1 });
    expect(d.steps[1]!.id).not.toBe('a');
    expect(d.steps[1]).toMatchObject({ tag: 'pharmacy-lead' });
    expect(d.trigger).toEqual({ type: 'manual' });
    expect(problems.length).toBe(2);
  });
  it('editing helpers are immutable', () => {
    const ins = insertStep(tree, { branchId: 'br', path: 'no' }, 0, { id: 'n1', type: 'exit' });
    expect((ins[1] as Extract<Step, { type: 'branch' }>).no).toHaveLength(1);
    expect((tree[1] as Extract<Step, { type: 'branch' }>).no).toHaveLength(0);
    expect(flattenSteps(removeStep(ins, 'br')).map((s) => s.id)).toEqual(['a', 'z']);
    expect(moveStep(tree, 'z', -1).map((s) => s.id)).toEqual(['a', 'z', 'br']);
    const cl = cloneWithNewIds(tree);
    expect(flattenSteps(cl).map((s) => s.id)).not.toContain('a');
  });
  it('review checklist blocks emails without mailbox/subject and empty branches', () => {
    const issues = reviewWorkflow(def([
      { ...send('e1', ''), mailboxId: null } as Step,
      { id: 'b', type: 'branch', condition: { kind: 'clicked', stepId: 'gone' }, yes: [], no: [] },
    ]), { mailboxes: [{ id: mb, status: 'active' }], templates: [], owners: [], workflows: [], selfId: null });
    const errors = issues.filter((i) => i.level === 'error').map((i) => i.message).join(' | ');
    expect(errors).toContain('mailbox');
    expect(errors).toContain('subject');
    expect(errors).toContain('nothing on either path');
    expect(errors).toContain('no longer exists');
  });
  it('every gallery template builds a valid workflow once a mailbox is chosen', () => {
    for (const t of WORKFLOW_TEMPLATES) {
      const d = t.build();
      const fixed = parseDefinition(JSON.parse(JSON.stringify(d).replaceAll('"mailboxId":null', `"mailboxId":"${mb}"`))).def;
      const errors = reviewWorkflow(fixed, { mailboxes: [{ id: mb, status: 'active' }], templates: [], owners: [{ id: own1, active: true }], workflows: [], selfId: null })
        .filter((i) => i.level === 'error');
      expect(errors, t.key).toEqual([]);
    }
  });
  it('wait-until finds the next weekday and time in the contact time zone (DST-safe)', () => {
    // Monday 10:00 London = 05:00 New York. Next Mon 09:00 NY is the same day at 13:00Z (EST, before DST on 8 March).
    expect(nextLocalTime(T0, [1], '09:00', 'America/New_York').toISOString()).toBe('2026-03-02T14:00:00.000Z');
    // Tuesday 09:00 Tokyo = Tuesday 00:00Z
    expect(nextLocalTime(T0, [2], '09:00', 'Asia/Tokyo').toISOString()).toBe('2026-03-03T00:00:00.000Z');
    // After the US spring-forward: Monday 9 March 09:00 New York is 13:00Z (EDT)
    expect(nextLocalTime(new Date('2026-03-03T00:00:00Z'), [1], '09:00', 'America/New_York').toISOString()).toBe('2026-03-09T13:00:00.000Z');
  });
});

// ───────────────────────── engine ─────────────────────────

describe('enrollment and audiences', () => {
  it('counts the audience with tag, company and lead-status filters', async () => {
    await contact(a, ['pharmacy']); await contact(a, ['pharmacy', 'customer']); await contact(a, ['global'], { company: 'Boots Ltd' });
    const n = (conditions: WorkflowDefinition['audience']['conditions']) => inA((tx) => countAudience(tx, a, { conditions }));
    expect(await n([{ kind: 'tags', op: 'any', values: ['pharmacy'] }])).toBe(2);
    expect(await n([{ kind: 'tags', op: 'any', values: ['pharmacy'] }, { kind: 'tags', op: 'none', values: ['customer'] }])).toBe(1);
    expect(await n([{ kind: 'company', op: 'contains', value: 'boots' }])).toBe(1);
    expect(await n([{ kind: 'lead_status', op: 'in', values: ['none'] }, { kind: 'company', op: 'contains', value: 'boots' }])).toBe(1);
  });

  it('audience trigger: enrolls existing matches on activation, then new matches as they appear', async () => {
    const tag = `seg-${n}`;
    const c1 = await contact(a, [tag]);
    const wid = await createWf(a, def([{ id: 't', type: 'add_tag', tag: 'nurtured' }], { trigger: { type: 'segment', enrollExisting: true }, audience: { conditions: [{ kind: 'tags', op: 'any', values: [tag] }] } }), 'draft');
    await inA((tx) => activateWorkflow(tx, a, wid));
    expect((await inA((tx) => scanAudienceTriggers(tx, a, eng()))).enrolled).toBe(1);
    const c2 = await contact(a, [tag]);
    expect((await inA((tx) => scanAudienceTriggers(tx, a, eng()))).enrolled).toBe(1);
    expect((await inA((tx) => scanAudienceTriggers(tx, a, eng()))).enrolled).toBe(0); // nobody twice
    const rows = await inA((tx) => q<{ contact_id: string }>(tx, sql`SELECT contact_id FROM custom_workflow_enrollments WHERE workflow_id = ${wid}`));
    expect(rows.map((r) => r.contact_id).sort()).toEqual([c1, c2].sort());
  });

  it('audience trigger without "enroll existing": only people who join after activation', async () => {
    const tag = `new-only-${n}`;
    await contact(a, [tag]);
    const wid = await createWf(a, def([{ id: 't', type: 'exit' }], { trigger: { type: 'segment', enrollExisting: false }, audience: { conditions: [{ kind: 'tags', op: 'any', values: [tag] }] } }), 'draft');
    expect((await inA((tx) => activateWorkflow(tx, a, wid))).baseline).toBe(1);
    expect((await inA((tx) => scanAudienceTriggers(tx, a, eng()))).enrolled).toBe(0);
    const later = await contact(a, ['other']);
    await inA((tx) => tx.execute(sql`UPDATE contacts SET tags = array_append(tags, ${tag}) WHERE id = ${later}`));
    expect((await inA((tx) => scanAudienceTriggers(tx, a, eng()))).enrolled).toBe(1);
  });

  it('exclusions, re-enrollment and the daily cap', async () => {
    const wid = await createWf(a, def([{ id: 'x', type: 'exit' }], { settings: { reenroll: false, unenrollOnGoal: true, excludeTags: ['customer'], excludeWorkflowIds: [], sendWindow: null, dailyCap: 2 } }));
    const cust = await contact(a, ['customer']);
    expect(await enroll(wid, cust)).toMatchObject({ ok: false, reason: 'has an excluded tag' });
    const p1 = await contact(a);
    expect((await enroll(wid, p1)).ok).toBe(true);
    expect(await enroll(wid, p1)).toMatchObject({ ok: false, reason: 'already enrolled' });
    await run();
    expect(await enroll(wid, p1)).toMatchObject({ ok: false, reason: 'already went through (re-enrollment is off)' });
    expect((await enroll(wid, await contact(a))).ok).toBe(true);
    expect(await enroll(wid, await contact(a))).toMatchObject({ ok: false, retryLater: true });
  });
});

describe('running steps', () => {
  it('queues workflow emails as ordinary messages that pass the pre-send check, exactly once', async () => {
    const wid = await createWf(a, def([send('e1'), { id: 'w', type: 'delay', mode: 'duration', amount: 2, unit: 'days' }, send('e2')]));
    const c = await contact(a);
    const r = await enroll(wid, c);
    if (!r.ok) throw new Error(r.reason);
    await run();
    let msgs = await wfMessages(r.enrollmentId);
    expect(msgs).toHaveLength(1);
    expect(msgs[0]).toMatchObject({ kind: 'workflow', status: 'queued', wf_step_id: 'e1', idempotency_key: `cwf:${r.enrollmentId}:e1:0` });
    expect(await inA((tx) => checkEligibility(tx, msgs[0]!.id))).toEqual({ ok: true });
    const links = await inA((tx) => q<{ url: string; is_honeypot: boolean }>(tx, sql`SELECT url, is_honeypot FROM links WHERE custom_workflow_id = ${wid} ORDER BY is_honeypot`));
    expect(links).toEqual([{ url: 'https://a.example/guide', is_honeypot: false }, { url: 'http://t.test/hp', is_honeypot: true }]);
    expect((await enrollment(r.enrollmentId)).current_step_id).toBe('w');

    // A retry/crash that rewinds the pointer must not send again: the step run is the idempotency key.
    await inA((tx) => tx.execute(sql`UPDATE custom_workflow_enrollments SET current_step_id = 'e1', next_run_at = ${T0} WHERE id = ${r.enrollmentId}`));
    await run();
    await run();
    msgs = await wfMessages(r.enrollmentId);
    expect(msgs).toHaveLength(1);

    // Two days later: the second email, then completion.
    await run(new Date(T0.getTime() + 2 * 86400_000 + 1000));
    msgs = await wfMessages(r.enrollmentId);
    expect(msgs.map((m) => m.wf_step_id)).toEqual(['e1', 'e2']);
    expect((await enrollment(r.enrollmentId)).status).toBe('completed');
  });

  it('only sends inside the business-hours window, in the contact time zone', async () => {
    const wid = await createWf(a, def([send('e1')], { settings: { reenroll: false, unenrollOnGoal: true, excludeTags: [], excludeWorkflowIds: [], sendWindow: { days: [1, 2, 3, 4, 5], start: '09:00', end: '17:00' }, dailyCap: null } }));
    const c = await contact(a, [], { tz: 'America/New_York' }); // 05:00 local at T0
    const r = await enroll(wid, c);
    if (!r.ok) throw new Error(r.reason);
    await run();
    expect(await wfMessages(r.enrollmentId)).toHaveLength(0);
    expect(new Date((await enrollment(r.enrollmentId)).next_run_at).toISOString()).toBe('2026-03-02T14:00:00.000Z');
    await run(new Date('2026-03-02T14:00:05Z'));
    expect(await wfMessages(r.enrollmentId)).toHaveLength(1);
  });

  it('if/then on a genuine click of an earlier workflow email (bot clicks never count)', async () => {
    const clicker = await contact(a), botted = await contact(a);
    const tags = async (cid: string) => (await inA((tx) => q<{ tags: string[] }>(tx, sql`SELECT tags FROM contacts WHERE id = ${cid}`)))[0]!.tags;
    const wid2 = await createWf(a, def([
      send('e1'),
      { id: 'w', type: 'delay', mode: 'duration', amount: 1, unit: 'hours' },
      { id: 'br', type: 'branch', condition: { kind: 'clicked', stepId: 'e1' }, yes: [{ id: 'hot', type: 'add_tag', tag: 'hot2' }], no: [{ id: 'cold', type: 'add_tag', tag: 'cold2' }] },
    ]));
    const e1 = await enroll(wid2, clicker), e2 = await enroll(wid2, botted);
    if (!e1.ok || !e2.ok) throw new Error('enroll');
    await run();
    const [m1] = await wfMessages(e1.enrollmentId), [m2] = await wfMessages(e2.enrollmentId);
    const [link] = await inA((tx) => q<{ id: string }>(tx, sql`SELECT id FROM links WHERE custom_workflow_id = ${wid2} AND NOT is_honeypot`));
    for (const [m, cls] of [[m1!, 'likely_human'], [m2!, 'known_automated']] as const) {
      const ev = id();
      await inA(async (tx) => {
        await tx.execute(sql`UPDATE messages SET status = 'accepted', accepted_at = ${T0} WHERE id = ${m.id}`);
        await tx.execute(sql`INSERT INTO raw_events (id, organization_id, message_id, link_id, type, occurred_at) VALUES (${ev}, ${a}, ${m.id}, ${link!.id}, 'click', ${T0})`);
        await tx.execute(sql`INSERT INTO event_classifications (event_id, occurred_at, organization_id, message_id, ruleset_version, class, confidence, reasons)
                             VALUES (${ev}, ${T0}, ${a}, ${m.id}, 2, ${cls}, 0.8, '[]'::jsonb)`);
      });
    }
    await run(new Date(T0.getTime() + 3600_000 + 1000));
    expect(await tags(clicker)).toContain('hot2');
    expect(await tags(botted)).toContain('cold2');
    const stats = await inA((tx) => workflowStepStats(tx, a, wid2, 2));
    expect(stats.get('br')).toMatchObject({ entered: 2, yes: 1, no: 1 });
    expect(stats.get('e1')).toMatchObject({ queued: 2, sent: 2, genuine_clicks: 1 });
  });

  it('goal met (reply) takes people out and blocks their queued emails', async () => {
    const wid = await createWf(a, def([send('e1'), { id: 'w', type: 'delay', mode: 'duration', amount: 3, unit: 'days' }, send('e2')], { goal: { kind: 'replied' } }));
    const c = await contact(a);
    const r = await enroll(wid, c);
    if (!r.ok) throw new Error(r.reason);
    await run();
    const [m] = await wfMessages(r.enrollmentId);
    await inA((tx) => tx.execute(sql`INSERT INTO inbound_events (organization_id, message_id, type, occurred_at) VALUES (${a}, ${m!.id}, 'reply', ${new Date(T0.getTime() + 3600_000)})`));
    expect(await inA((tx) => sweepGoals(tx, a))).toBeGreaterThanOrEqual(1);
    expect((await enrollment(r.enrollmentId)).status).toBe('goal_met');
    expect(await inA((tx) => checkEligibility(tx, m!.id))).toMatchObject({ ok: false, reason: 'workflow_not_active' });
    const sum = (await inA((tx) => workflowSummaries(tx, a))).get(wid);
    expect(sum).toMatchObject({ total: 1, goal_met: 1, active: 0 });
  });

  it('unsubscribe (or bounce/erasure) exits every workflow at once', async () => {
    const wid = await createWf(a, def([send('e1'), { id: 'w', type: 'delay', mode: 'duration', amount: 3, unit: 'days' }, send('e2')]));
    const c = await contact(a);
    const r = await enroll(wid, c);
    if (!r.ok) throw new Error(r.reason);
    await run();
    await inA((tx) => tx.execute(sql`UPDATE contacts SET status = 'unsubscribed' WHERE id = ${c}`));
    expect(await enrollment(r.enrollmentId)).toMatchObject({ status: 'exited', exit_reason: 'contact unsubscribed' });
    expect((await wfMessages(r.enrollmentId))[0]!.status).toBe('blocked');
  });

  it('manual unenroll blocks queued emails; a paused workflow holds them instead', async () => {
    const wid = await createWf(a, def([send('e1'), { id: 'w', type: 'delay', mode: 'duration', amount: 1, unit: 'days' }]));
    const c = await contact(a), c2 = await contact(a);
    const r = await enroll(wid, c), r2 = await enroll(wid, c2);
    if (!r.ok || !r2.ok) throw new Error('enroll');
    await run();
    const [m1] = await wfMessages(r.enrollmentId), [m2] = await wfMessages(r2.enrollmentId);
    await inA((tx) => unenroll(tx, a, r.enrollmentId, 'unenrolled by test'));
    expect(await inA((tx) => checkEligibility(tx, m1!.id))).toMatchObject({ reason: 'workflow_not_active' });
    await inA((tx) => tx.execute(sql`UPDATE custom_workflows SET status = 'paused' WHERE id = ${wid}`));
    expect(await inA((tx) => checkEligibility(tx, m2!.id))).toMatchObject({ reason: 'workflow_not_active', detail: 'paused' });
  });
});

describe('event triggers and CRM steps', () => {
  it('a genuine click (recorded by the CRM) enrolls in the hot-lead workflow: owner, alert and task', async () => {
    const wid = await createWf(a, def([
      { id: 'own', type: 'assign_owner', mode: 'round_robin', ownerId: null, onlyIfUnassigned: true },
      { id: 'ntf', type: 'notify_owner', message: '{{name}} clicked!' },
      { id: 'tsk', type: 'create_task', title: 'Call {{first_name}}', dueInHours: 2 },
    ], { trigger: { type: 'event', event: 'genuine_click', campaignId: null, status: null, tag: null } }));
    const c = await contact(a);
    const camp = id(), msg = id(), link = id(), ev = id();
    await inA(async (tx) => {
      await tx.execute(sql`INSERT INTO campaigns (id, organization_id, name, status, mailbox_id) VALUES (${camp}, ${a}, 'C', 'sending', ${mb})`);
      await tx.execute(sql`INSERT INTO links (id, organization_id, campaign_id, url, label) VALUES (${link}, ${a}, ${camp}, 'https://x.example', 'X')`);
      await tx.execute(sql`INSERT INTO messages (id, organization_id, campaign_id, contact_id, mailbox_id, idempotency_key, message_id_header, status, accepted_at)
                           VALUES (${msg}, ${a}, ${camp}, ${c}, ${mb}, ${'k' + msg}, ${'<' + msg + '@x>'}, 'accepted', now())`);
      await tx.execute(sql`INSERT INTO raw_events (id, organization_id, message_id, link_id, type, occurred_at) VALUES (${ev}, ${a}, ${msg}, ${link}, 'click', now())`);
      await leadSignalFromEvent(tx, ev, human, { appOrigin: 'http://app.test', notify: false });
    });
    expect((await inA((tx) => consumeWorkflowEvents(tx, a, eng()))).enrolled).toBe(1);
    await run();
    const [e] = await inA((tx) => q<{ id: string; status: string }>(tx, sql`SELECT id, status FROM custom_workflow_enrollments WHERE workflow_id = ${wid}`));
    expect(e!.status).toBe('completed');
    // The prebuilt "genuine click -> lead" rule already assigned Jonathan; the step keeps that owner.
    expect((await runsOf(e!.id)).map((r) => r.outcome)).toEqual(['already has an owner', 'notified Jonathan', 'task for Jonathan']);
    const [task] = await inA((tx) => q<{ title: string }>(tx, sql`SELECT title FROM workflow_tasks WHERE enrollment_id = ${e!.id}`));
    expect(task!.title).toMatch(/^Call P\d+$/); // placeholder filled
    const alerts = await inA((tx) => q<{ kind: string; text_body: string }>(tx, sql`SELECT kind, text_body FROM notifications WHERE kind = 'workflow_alert'`));
    expect(alerts.length).toBe(2);
    expect(alerts.some((x) => x.text_body.includes('clicked!'))).toBe(true);
  });

  it('tag added triggers; re-enrollment on lets the same person go through again', async () => {
    const wid = await createWf(a, def([{ id: 'x', type: 'exit' }], {
      trigger: { type: 'event', event: 'tag_added', campaignId: null, status: null, tag: 'attended-event' },
      settings: { reenroll: true, unenrollOnGoal: true, excludeTags: [], excludeWorkflowIds: [], sendWindow: null, dailyCap: null },
    }));
    const c = await contact(a);
    const tagIt = () => inA((tx) => tx.execute(sql`UPDATE contacts SET tags = array_append(tags, 'attended-event') WHERE id = ${c}`));
    await tagIt();
    expect((await inA((tx) => consumeWorkflowEvents(tx, a, eng()))).enrolled).toBe(1);
    await run();
    await inA((tx) => tx.execute(sql`UPDATE contacts SET tags = array_remove(tags, 'attended-event') WHERE id = ${c}`));
    await tagIt();
    expect((await inA((tx) => consumeWorkflowEvents(tx, a, eng()))).enrolled).toBe(1);
    const n2 = await inA((tx) => q<{ n: number }>(tx, sql`SELECT count(*)::int AS n FROM custom_workflow_enrollments WHERE workflow_id = ${wid}`));
    expect(n2[0]!.n).toBe(2);
  });
});

describe('editing an active workflow', () => {
  it('people keep their place by step id; a deleted step moves them on; nothing re-runs', async () => {
    const wid = await createWf(a, def([
      { id: 't1', type: 'add_tag', tag: 'one' },
      { id: 'w1', type: 'delay', mode: 'duration', amount: 1, unit: 'days' },
      { id: 't2', type: 'add_tag', tag: 'two' },
    ]));
    const c = await contact(a);
    const r = await enroll(wid, c);
    if (!r.ok) throw new Error(r.reason);
    await run();
    expect((await enrollment(r.enrollmentId)).current_step_id).toBe('w1');
    // Publish a new version: the delay they are waiting on is deleted, a new step is added at the top.
    await inA((tx) => tx.execute(sql`UPDATE custom_workflows SET pending = ${JSON.stringify(def([
      { id: 'new', type: 'add_tag', tag: 'new-first' }, { id: 't1', type: 'add_tag', tag: 'one' }, { id: 't2', type: 'add_tag', tag: 'two' },
    ]))}::jsonb WHERE id = ${wid}`));
    expect(await inA((tx) => publishPending(tx, a, wid, null))).toBe(true);
    await run(new Date(T0.getTime() + 2 * 86400_000));
    const e = await enrollment(r.enrollmentId);
    expect(e.status).toBe('completed');
    const runs = (await runsOf(r.enrollmentId)).map((x) => x.step_id);
    expect(runs).toEqual(['t1', 'w1', 't2']); // "new" was not run for them, t1 not repeated
    const [v] = await inA((tx) => q<{ version: number; pending: unknown }>(tx, sql`SELECT version, pending FROM custom_workflows WHERE id = ${wid}`));
    expect(v).toMatchObject({ version: 2, pending: null });
  });

  it('when none of their steps exist any more they exit with a reason', async () => {
    const wid = await createWf(a, def([{ id: 'w1', type: 'delay', mode: 'duration', amount: 1, unit: 'days' }, { id: 't2', type: 'add_tag', tag: 'two' }]));
    const r = await enroll(wid, await contact(a));
    if (!r.ok) throw new Error(r.reason);
    await run();
    await inA((tx) => tx.execute(sql`UPDATE custom_workflows SET steps = ${JSON.stringify([{ id: 'z', type: 'exit' }])}::jsonb WHERE id = ${wid}`));
    await run(new Date(T0.getTime() + 2 * 86400_000));
    expect(await enrollment(r.enrollmentId)).toMatchObject({ status: 'exited', exit_reason: 'step removed from the workflow' });
  });

  it('go-to loops are bounded', async () => {
    const wid = await createWf(a, def([{ id: 'loop', type: 'add_tag', tag: 'l' }, { id: 'g', type: 'goto', target: 'loop' }]));
    const r = await enroll(wid, await contact(a));
    if (!r.ok) throw new Error(r.reason);
    for (let i = 0; i < 3; i++) await run();
    expect((await enrollment(r.enrollmentId)).exit_reason).toMatch(/loops/);
  });
});

describe('isolation between businesses', () => {
  it('B cannot see or touch A\'s workflows, enrollments, runs or tasks', async () => {
    const wid = await createWf(a, def([{ id: 'x', type: 'exit' }]));
    for (const t of ['custom_workflows', 'custom_workflow_enrollments', 'custom_workflow_step_runs', 'workflow_tasks', 'custom_workflow_events', 'custom_workflow_segment_members']) {
      const rows = await inB((tx) => q(tx, sql.raw(`SELECT 1 FROM ${t}`)));
      expect(rows, t).toHaveLength(0);
    }
    expect(await inB((tx) => loadWorkflow(tx, b, wid))).toBeNull();
    const cB = await contact(b);
    const err = await pgError(inB((tx) => tx.execute(sql`
      INSERT INTO custom_workflow_enrollments (organization_id, workflow_id, contact_id, source) VALUES (${a}, ${wid}, ${cB}, 'manual')`)));
    expect(err).toMatch(/row-level security|violates/);
    const upd = await inB((tx) => q(tx, sql`UPDATE custom_workflows SET status = 'archived' WHERE id = ${wid} RETURNING id`));
    expect(upd).toHaveLength(0);
  });

  it('B\'s worker run never processes A\'s enrollments', async () => {
    const wid = await createWf(a, def([{ id: 't', type: 'add_tag', tag: 'only-a' }]));
    const r = await enroll(wid, await contact(a));
    if (!r.ok) throw new Error(r.reason);
    const s = await inB((tx) => runWorkflowSteps(tx, b, eng()));
    expect(s.processed).toBe(0);
    expect((await enrollment(r.enrollmentId)).status).toBe('active');
  });
});
