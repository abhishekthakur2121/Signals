import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { activateWorkflow, migrate, pgliteRunner, rowsOf, withTenant, type Db, type WorkflowDefinition } from '@signal/db';
import { verifyToken } from '@signal/engagement';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runCustomWorkflows } from '../src/custom-workflows';
import { dispatchOrg, type DispatchEnv } from '../src/dispatch';
import { createMailer } from '../src/mailer';

const id = () => randomUUID();
const g = id(), a = id(), dom = id(), mb = id(), pat = id(), sam = id(), wf = id();
const SECRET = Buffer.alloc(32, 7).toString('base64');
let pg: PGlite;
let db: Db;
const ctx = { userId: null, groupId: g, orgIds: [a] };
const env = (): DispatchEnv => ({ mailer: createMailer(db, { EMAIL_MODE: 'capture' }), trackOrigin: 'https://t.test', secret: SECRET, crm: { appOrigin: 'http://app.test' }, minGapMs: 0, batch: 50 });

const def: WorkflowDefinition = {
  trigger: { type: 'segment', enrollExisting: true },
  audience: { conditions: [{ kind: 'tags', op: 'any', values: ['pharmacy'] }] },
  goal: { kind: 'replied' },
  settings: { reenroll: false, unenrollOnGoal: true, excludeTags: [], excludeWorkflowIds: [], sendWindow: null, dailyCap: null },
  steps: [
    { id: 'e1', type: 'send_email', name: 'Intro', mailboxId: mb, source: 'custom', templateId: null, subject: 'Hello {{first_name|there}}', body: 'Hi {{first_name|there}},\n\nOur guide: https://a.example/guide\n\nBest,\n{{sender_name}}' },
    { id: 'w1', type: 'delay', mode: 'duration', amount: 2, unit: 'days' },
  ],
};

beforeAll(async () => {
  pg = new PGlite();
  await migrate(pgliteRunner(pg));
  db = drizzle(pg) as unknown as Db;
  const q = (s: string, p: unknown[] = []) => pg.query(s, p);
  await q(`INSERT INTO groups (id, name) VALUES ($1,'G')`, [g]);
  await q(`INSERT INTO organizations (id, group_id, slug, name) VALUES ($1,$2,'biz-a','A')`, [a, g]);
  await q(`INSERT INTO sending_domains (id, organization_id, domain) VALUES ($1,$2,'m.a.test')`, [dom, a]);
  await q(`INSERT INTO mailboxes (id, organization_id, domain_id, address, display_name, provider, daily_limit) VALUES ($1,$2,$3,'jon@m.a.test','Jonathan','smtp',100)`, [mb, a, dom]);
  await q(`INSERT INTO contacts (id, organization_id, email, email_normalized, first_name, recipient_type, lawful_basis, status, tags) VALUES
    ($1,$3,'pat@corp.test','pat@corp.test','Pat','corporate','legitimate_interests','active','{pharmacy}'),
    ($2,$3,'sam@corp.test','sam@corp.test','Sam','corporate','legitimate_interests','active','{}')`, [pat, sam, a]);
  await q(`INSERT INTO custom_workflows (id, organization_id, name, trigger, audience, goal, settings, steps) VALUES ($1,$2,'Pharmacy nurture',$3,$4,$5,$6,$7)`,
    [wf, a, JSON.stringify(def.trigger), JSON.stringify(def.audience), JSON.stringify(def.goal), JSON.stringify(def.settings), JSON.stringify(def.steps)]);
  await pg.exec('SET ROLE signal_app');
  await withTenant(db, ctx, (tx) => activateWorkflow(tx, a, wf));
});
afterAll(() => pg.close());

describe('custom workflows in the worker', () => {
  it('the job enrolls the audience and queues the workflow email; the dispatcher sends it like any other email', async () => {
    const r = await runCustomWorkflows(db, a, { appOrigin: 'http://app.test', trackOrigin: 'https://t.test' });
    expect(r.enrolled).toBe(1);
    expect(r.steps.emails).toBe(1);
    // a second tick does nothing new (idempotent; Pat now waits on the delay)
    const again = await runCustomWorkflows(db, a, { appOrigin: 'http://app.test', trackOrigin: 'https://t.test' });
    expect(again.steps.emails).toBe(0);

    await withTenant(db, ctx, (tx) => tx.execute(sql`UPDATE custom_workflows SET status = 'paused' WHERE id = ${wf}`));
    expect(await dispatchOrg(db, a, env())).toMatchObject({ sent: 0 });
    const [held] = await withTenant(db, ctx, async (tx) => rowsOf<{ status: string }>(await tx.execute(sql`SELECT status FROM messages WHERE custom_workflow_id = ${wf}`)));
    expect(held?.status).toBe('queued'); // paused: held, not blocked

    await withTenant(db, ctx, (tx) => tx.execute(sql`UPDATE custom_workflows SET status = 'active' WHERE id = ${wf}`));
    expect(await dispatchOrg(db, a, env())).toMatchObject({ sent: 1, blocked: 0 });
    const [c] = await withTenant(db, ctx, async (tx) => rowsOf<{ to_addr: string; subject: string; text_body: string; html_body: string; headers: Record<string, string> }>(await tx.execute(sql`
      SELECT mc.to_addr, mc.subject, mc.text_body, mc.html_body, mc.headers FROM mail_captures mc JOIN messages m ON m.id = mc.message_id WHERE m.custom_workflow_id = ${wf}`)));
    expect(c).toMatchObject({ to_addr: 'pat@corp.test', subject: 'Hello Pat' });
    expect(c!.text_body).toContain('Hi Pat,');
    expect(c!.text_body).toContain('Jonathan');
    expect(c!.headers['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click');
    const tokens = [...c!.html_body.matchAll(/https:\/\/t\.test\/c\/([A-Za-z0-9_\-.]+)/g)].map((m) => verifyToken(m[1]!, SECRET));
    expect(tokens.length).toBe(2); // the guide link and the hidden bot-trap link
    const links = await withTenant(db, ctx, async (tx) => rowsOf<{ id: string; is_honeypot: boolean }>(await tx.execute(sql`SELECT id, is_honeypot FROM links WHERE custom_workflow_id = ${wf}`)));
    expect(tokens.map((t) => t?.l).sort()).toEqual(links.map((l) => l.id).sort());
    const [act] = await withTenant(db, ctx, async (tx) => rowsOf<{ n: number }>(await tx.execute(sql`SELECT count(*)::int AS n FROM messages WHERE contact_id = ${sam}`)));
    expect(act?.n).toBe(0); // not in the audience
  });
});
