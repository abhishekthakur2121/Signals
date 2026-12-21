// Demo custom workflows for the development seed. Never run against a production database.
//
// Tags demo contacts (pharmacy / customer, time zones), creates workflows from the gallery and then
// SIMULATES the last ten days by running the real engine with a moving clock: audiences enroll,
// steps run, emails are queued exactly as in production and then marked accepted (no email is sent),
// and a share of recipients genuinely click, get scanned by bots or reply, so branches, goals and
// the Performance / Enrollment history screens have realistic data.
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';

import { rowsOf, withTenant, type Db, type Tx } from '../tenant';
import { activateWorkflow, enrollContact, loadWorkflow, runWorkflowSteps, scanAudienceTriggers, sweepGoals, type EngineEnv } from './engine';
import { parseDefinition, WORKFLOW_TEMPLATES, type WorkflowDefinition } from './graph';

const TZ = ['Europe/London', 'Europe/London', 'Europe/London', 'Europe/Dublin', 'America/New_York', 'Asia/Kolkata', 'Australia/Sydney'];

interface DemoWf { template: string; name?: string; dailyCap: number | null; status: 'active' | 'paused' | 'draft'; exclude?: string[] }

const PLAN: Record<string, { pharmacyShare: number; workflows: DemoWf[] }> = {
  gempro: {
    pharmacyShare: 0.3,
    workflows: [
      { template: 'pharmacy_nurture', name: 'Pharmacy nurture', dailyCap: 8, status: 'active' },
      { template: 'global_nurture', name: 'Global nurture', dailyCap: 10, status: 'active', exclude: ['pharmacy_nurture'] },
      { template: 'hot_lead_fast_track', dailyCap: null, status: 'active' },
      { template: 'reengage_cold', dailyCap: 20, status: 'draft' },
    ],
  },
  aivaco: {
    pharmacyShare: 0.12,
    workflows: [
      { template: 'global_nurture', name: 'Global nurture', dailyCap: 6, status: 'active' },
      { template: 'post_event_followup', dailyCap: null, status: 'paused' },
    ],
  },
};

export async function seedCustomWorkflowDemo(db: Db, a: {
  groupId: string; orgId: string; slug: string; adminId: string; now: Date; rnd: () => number;
  appOrigin?: string; trackOrigin?: string; rulesetVersion: number; days?: number;
}): Promise<void> {
  const plan = PLAN[a.slug];
  if (!plan) return;
  const ctx = { userId: null, groupId: a.groupId, orgIds: [a.orgId] };
  const env = (now: Date): EngineEnv => ({ appOrigin: a.appOrigin ?? 'http://localhost:3000', trackOrigin: a.trackOrigin ?? 'http://localhost:8082', rulesetVersion: a.rulesetVersion, now });

  // 1. Segment tags and time zones on the demo contacts.
  await withTenant(db, ctx, async (tx) => {
    const ids = rowsOf<{ id: string }>(await tx.execute(sql`SELECT id FROM contacts WHERE organization_id = ${a.orgId} ORDER BY email`)).map((r) => r.id);
    const pharmacy: string[] = [], customer: string[] = [];
    const tz: Record<string, string[]> = {};
    for (const id of ids) {
      const r = a.rnd();
      if (r < plan.pharmacyShare) pharmacy.push(id);
      else if (r > 0.97) customer.push(id);
      const zone = TZ[Math.floor(a.rnd() * TZ.length)]!;
      (tz[zone] ??= []).push(id);
    }
    const arr = (v: string[]) => `{${v.join(',')}}`;
    await tx.execute(sql`UPDATE contacts SET tags = array_append(tags, 'pharmacy') WHERE organization_id = ${a.orgId} AND id = ANY (${arr(pharmacy)}::uuid[])`);
    await tx.execute(sql`UPDATE contacts SET tags = array_append(tags, 'customer') WHERE organization_id = ${a.orgId} AND id = ANY (${arr(customer)}::uuid[])`);
    for (const [zone, list] of Object.entries(tz)) {
      await tx.execute(sql`UPDATE contacts SET timezone = ${zone} WHERE organization_id = ${a.orgId} AND id = ANY (${arr(list)}::uuid[])`);
    }
  });

  // 2. Workflows from the gallery, as an admin would create them.
  const days = a.days ?? 10;
  const start = new Date(a.now.getTime() - days * 86_400_000);
  const byTemplate = new Map<string, string>();
  await withTenant(db, ctx, async (tx) => {
    const [mb] = rowsOf<{ id: string }>(await tx.execute(sql`
      SELECT id FROM mailboxes WHERE organization_id = ${a.orgId} ORDER BY (status = 'active') DESC, created_at LIMIT 1`));
    for (const w of plan.workflows) {
      const t = WORKFLOW_TEMPLATES.find((x) => x.key === w.template);
      if (!t) continue;
      let def: WorkflowDefinition = parseDefinition(JSON.parse(JSON.stringify(t.build()).replaceAll('"mailboxId":null', `"mailboxId":${JSON.stringify(mb?.id ?? null)}`))).def;
      def = { ...def, settings: { ...def.settings, dailyCap: w.dailyCap, excludeWorkflowIds: (w.exclude ?? []).map((k) => byTemplate.get(k)).filter((x): x is string => !!x) } };
      const [row] = rowsOf<{ id: string }>(await tx.execute(sql`
        INSERT INTO custom_workflows (organization_id, name, description, folder, trigger, audience, goal, settings, steps, template_key,
                                      created_by, updated_by, created_at)
        VALUES (${a.orgId}, ${w.name ?? t.name}, ${t.description}, ${t.folder}, ${JSON.stringify(def.trigger)}::jsonb, ${JSON.stringify(def.audience)}::jsonb,
                ${JSON.stringify(def.goal)}::jsonb, ${JSON.stringify(def.settings)}::jsonb, ${JSON.stringify(def.steps)}::jsonb, ${t.key},
                ${a.adminId}, ${a.adminId}, ${start})
        RETURNING id`));
      byTemplate.set(w.template, row!.id);
      if (w.status !== 'draft') {
        await activateWorkflow(tx, a.orgId, row!.id);
        await tx.execute(sql`UPDATE custom_workflows SET activated_at = ${start} WHERE id = ${row!.id}`);
      }
    }
  });

  // 3. Simulate the last days: one engine pass each working morning and afternoon.
  for (let d = days; d >= 0; d--) {
    for (const hour of [10, 15]) {
      const t = new Date(a.now.getTime() - d * 86_400_000);
      t.setUTCHours(hour, 0, 0, 0);
      if (t > a.now) continue;
      await withTenant(db, ctx, async (tx) => {
        await scanAudienceTriggers(tx, a.orgId, env(t));
        if (d === 2 && hour === 10) await enrollHotLeads(tx, a, byTemplate.get('hot_lead_fast_track'), t);
        for (let round = 0; round < 12; round++) {
          const r = await runWorkflowSteps(tx, a.orgId, env(t), 200);
          if (!r.processed) break;
        }
        await deliverAndEngage(tx, a, t);
        await sweepGoals(tx, a.orgId);
      });
    }
  }

  // 4. Pause the workflow planned as paused (after it ran for a while) and settle demo alerts.
  await withTenant(db, ctx, async (tx) => {
    for (const w of plan.workflows.filter((x) => x.status === 'paused')) {
      const id = byTemplate.get(w.template);
      if (id) await tx.execute(sql`UPDATE custom_workflows SET status = 'paused', paused_at = ${new Date(a.now.getTime() - 86_400_000)} WHERE id = ${id}`);
    }
    // Demo data: owner alerts count as already delivered so the worker does not email example.com owners.
    await tx.execute(sql`
      UPDATE notifications SET status = 'sent', sent_at = created_at WHERE organization_id = ${a.orgId} AND kind = 'workflow_alert' AND status = 'queued'`);
    await tx.execute(sql`UPDATE custom_workflow_events SET processed_at = now() WHERE organization_id = ${a.orgId} AND processed_at IS NULL`);
  });
}

async function enrollHotLeads(tx: Tx, a: { orgId: string }, workflowId: string | undefined, now: Date) {
  if (!workflowId) return;
  const wf = await loadWorkflow(tx, a.orgId, workflowId);
  if (!wf) return;
  const leads = rowsOf<{ contact_id: string }>(await tx.execute(sql`
    SELECT contact_id FROM leads WHERE organization_id = ${a.orgId} AND genuine_clicks > 0 ORDER BY score DESC LIMIT 4`));
  for (const l of leads) await enrollContact(tx, a.orgId, wf, l.contact_id, 'event', { skipAudience: true, now, detail: { event: 'genuine_click', demo: true } });
}

/** Marks the emails the engine queued as delivered and simulates how people (and bots) react. */
async function deliverAndEngage(tx: Tx, a: { orgId: string; rnd: () => number; rulesetVersion: number }, now: Date) {
  const msgs = rowsOf<{ id: string; custom_workflow_id: string; wf_step_id: string }>(await tx.execute(sql`
    UPDATE messages SET status = 'accepted', accepted_at = ${now}, created_at = ${now}, subject = COALESCE(wf_subject, subject)
    WHERE organization_id = ${a.orgId} AND kind = 'workflow' AND status = 'queued'
    RETURNING id, custom_workflow_id, wf_step_id`));
  if (!msgs.length) return;
  const links = rowsOf<{ id: string; custom_workflow_id: string; wf_step_id: string | null; is_honeypot: boolean }>(await tx.execute(sql`
    SELECT id, custom_workflow_id, wf_step_id, is_honeypot FROM links WHERE organization_id = ${a.orgId} AND custom_workflow_id IS NOT NULL`));
  const events: { id: string; msg: string; link: string | null; type: 'open' | 'click'; at: Date; cls: string; ua: string }[] = [];
  const replies: { msg: string; at: Date }[] = [];
  for (const m of msgs) {
    const stepLink = links.find((l) => l.custom_workflow_id === m.custom_workflow_id && l.wf_step_id === m.wf_step_id && !l.is_honeypot);
    const trap = links.find((l) => l.custom_workflow_id === m.custom_workflow_id && l.is_honeypot);
    const later = (mins: number) => new Date(now.getTime() + mins * 60_000);
    if (a.rnd() < 0.35 && stepLink) {
      // Security scanner: clicks every link (including the hidden trap) within seconds of delivery.
      events.push({ id: randomUUID(), msg: m.id, link: stepLink.id, type: 'click', at: later(0.2), cls: 'known_automated', ua: 'Mozilla/5.0 (compatible; scanner)' });
      if (trap) events.push({ id: randomUUID(), msg: m.id, link: trap.id, type: 'click', at: later(0.25), cls: 'known_automated', ua: 'Mozilla/5.0 (compatible; scanner)' });
    }
    const r = a.rnd();
    if (r < 0.4) events.push({ id: randomUUID(), msg: m.id, link: null, type: 'open', at: later(30 + a.rnd() * 300), cls: 'likely_human', ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36' });
    if (r < 0.16 && stepLink) events.push({ id: randomUUID(), msg: m.id, link: stepLink.id, type: 'click', at: later(45 + a.rnd() * 300), cls: 'likely_human', ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36' });
    if (a.rnd() < 0.06) replies.push({ msg: m.id, at: later(120 + a.rnd() * 600) });
  }
  for (const e of events) {
    await tx.execute(sql`
      INSERT INTO raw_events (id, organization_id, message_id, link_id, type, occurred_at, ip, user_agent, http_method)
      VALUES (${e.id}, ${a.orgId}, ${e.msg}, ${e.link}, ${e.type}, ${e.at}, ${e.cls === 'likely_human' ? '81.2.69.160' : '52.95.110.1'}, ${e.ua}, 'GET')`);
    await tx.execute(sql`
      INSERT INTO event_classifications (event_id, occurred_at, organization_id, message_id, ruleset_version, class, confidence, reasons)
      VALUES (${e.id}, ${e.at}, ${a.orgId}, ${e.msg}, ${a.rulesetVersion}, ${e.cls}, ${e.cls === 'likely_human' ? 0.86 : 0.97},
              ${JSON.stringify(e.cls === 'likely_human' ? ['human_timing'] : ['scanner_burst'])}::jsonb)`);
  }
  for (const r of replies) {
    await tx.execute(sql`
      INSERT INTO inbound_events (organization_id, message_id, type, occurred_at) VALUES (${a.orgId}, ${r.msg}, 'reply', ${r.at})`);
  }
}
