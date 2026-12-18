import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { activateWorkflow, migrate, pgliteRunner, runCustomWorkflowsOnce, withTenant, WORKFLOW_TEMPLATES, type Db } from '@signal/db';
import { drizzle } from 'drizzle-orm/pglite';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// The page data loaders run their SQL against a real (in-memory) database with the app role and RLS.
const holder: { db: Db | null } = { db: null };
vi.mock('../src/lib/db', () => ({ db: () => holder.db }));
const { contactWorkflows, listCustomWorkflows, listEnrollments, loadBuilder } = await import('../src/lib/custom-workflows');

const id = () => randomUUID();
const g = id(), a = id(), b = id(), dom = id(), mb = id(), pat = id(), sam = id(), wf = id(), draft = id();
let pg: PGlite;
const ctxA = { userId: null, groupId: g, orgIds: [a] };
const ctxB = { userId: null, groupId: g, orgIds: [b] };

beforeAll(async () => {
  pg = new PGlite();
  await migrate(pgliteRunner(pg));
  holder.db = drizzle(pg) as unknown as Db;
  const q = (s: string, p: unknown[] = []) => pg.query(s, p);
  await q(`INSERT INTO groups (id, name) VALUES ($1,'G')`, [g]);
  await q(`INSERT INTO organizations (id, group_id, slug, name) VALUES ($1,$3,'biz-a','A'), ($2,$3,'biz-b','B')`, [a, b, g]);
  await q(`INSERT INTO sending_domains (id, organization_id, domain) VALUES ($1,$2,'m.a.test')`, [dom, a]);
  await q(`INSERT INTO mailboxes (id, organization_id, domain_id, address, display_name, provider, daily_limit) VALUES ($1,$2,$3,'jon@m.a.test','Jonathan','smtp',100)`, [mb, a, dom]);
  await q(`INSERT INTO lead_owners (organization_id, name, email) VALUES ($1,'Jonathan','jon@corp.test')`, [a]);
  await q(`INSERT INTO contacts (id, organization_id, email, email_normalized, first_name, company, recipient_type, lawful_basis, status, tags, custom_fields) VALUES
    ($1,$3,'pat@corp.test','pat@corp.test','Pat','Northway Pharmacy','corporate','legitimate_interests','active','{pharmacy}','{"region":"north"}'),
    ($2,$3,'sam@corp.test','sam@corp.test','Sam','Acme','corporate','legitimate_interests','active','{}','{}')`, [pat, sam, a]);
  const d = JSON.parse(JSON.stringify(WORKFLOW_TEMPLATES.find((t) => t.key === 'pharmacy_nurture')!.build()).replaceAll('"mailboxId":null', `"mailboxId":"${mb}"`));
  await q(`INSERT INTO custom_workflows (id, organization_id, name, folder, trigger, audience, goal, settings, steps) VALUES
    ($1,$3,'Pharmacy nurture','Pharmacy',$4,$5,$6,$7,$8), ($2,$3,'Draft one',NULL,'{"type":"manual"}','{"conditions":[]}','{"kind":"none"}','{}','[]')`,
    [wf, draft, a, JSON.stringify(d.trigger), JSON.stringify(d.audience), JSON.stringify(d.goal), JSON.stringify(d.settings), JSON.stringify(d.steps)]);
  await pg.exec('SET ROLE signal_app');
  await withTenant(holder.db, ctxA, async (tx) => {
    await activateWorkflow(tx, a, wf);
    await runCustomWorkflowsOnce(tx, a, { appOrigin: 'http://app.test' });
  });
});
afterAll(() => pg.close());

describe('workflow page data', () => {
  it('list: stats, trigger and audience text per workflow', async () => {
    const rows = await listCustomWorkflows(ctxA, a);
    expect(rows.map((r) => r.name).sort()).toEqual(['Draft one', 'Pharmacy nurture']);
    const p = rows.find((r) => r.id === wf)!;
    expect(p).toMatchObject({ status: 'active', folder: 'Pharmacy', active: 1, total: 1, goalKind: 'replied' });
    expect(p.audience).toContain('pharmacy');
    expect(await listCustomWorkflows(ctxB, b)).toEqual([]); // the other business sees nothing
  });

  it('builder: definition, options, live audience count and per-step stats', async () => {
    const d = (await loadBuilder(ctxA, a, wf))!;
    expect(d.status).toBe('active');
    expect(d.audienceCount).toBe(1);
    expect(d.mailboxes.map((m) => m.address)).toEqual(['jon@m.a.test']);
    expect(d.owners.map((o) => o.name)).toEqual(['Jonathan']);
    expect(d.tags).toContain('pharmacy');
    expect(d.fields).toContain('region');
    const first = d.def.steps[0]!;
    expect(d.stepStats[first.id]).toMatchObject({ entered: 1, queued: 1 });
    expect(d.summary).toMatchObject({ active: 1, total: 1 });
    expect(await loadBuilder(ctxB, b, wf)).toBeNull();
  });

  it('enrollment history and the contact view', async () => {
    const h = await listEnrollments(ctxA, a, wf, {});
    expect(h.rows).toHaveLength(1);
    expect(h.rows[0]).toMatchObject({ email: 'pat@corp.test', status: 'active', source: 'segment', lastOutcome: 'email queued' });
    expect(h.counts).toEqual({ active: 1 });
    expect((await listEnrollments(ctxA, a, wf, { q: 'nobody' })).rows).toHaveLength(0);
    expect((await listEnrollments(ctxA, a, wf, { status: 'goal_met' })).rows).toHaveLength(0);
    const c = await contactWorkflows(ctxA, a, pat);
    expect(c.enrollments.map((e) => e.name)).toEqual(['Pharmacy nurture']);
    expect((await contactWorkflows(ctxA, a, sam)).enrollments).toHaveLength(0);
  });
});
