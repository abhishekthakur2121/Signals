import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pgliteRunner } from '../src/runners';
import { seed } from '../src/seed';
import { freshDb } from './helpers';

let env: Awaited<ReturnType<typeof freshDb>>;

beforeAll(async () => {
  env = await freshDb();
  await seed(pgliteRunner(env.pg), env.db, { passwordHash: 'not-a-real-hash' });
}, 240_000);
afterAll(() => env.pg.close());

describe('seed + rollups', () => {
  it('creates six businesses in one group', async () => {
    const r = await env.pg.query<{ n: number }>(`SELECT count(*)::int AS n FROM organizations`);
    expect(r.rows[0]!.n).toBe(6);
  });

  it('rollups agree with raw data for every campaign', async () => {
    const r = await env.pg.query<{ campaign_id: string; rollup: number; raw: number; human: number; rhuman: number }>(`
      SELECT c.id AS campaign_id,
        (SELECT coalesce(sum(raw_clicks),0)::int FROM rollup_campaign_daily x WHERE x.campaign_id = c.id) AS rollup,
        (SELECT count(*)::int FROM raw_events e JOIN messages m ON m.id = e.message_id
           WHERE m.campaign_id = c.id AND e.type = 'click') AS raw,
        (SELECT coalesce(sum(human_clicks),0)::int FROM rollup_campaign_daily x WHERE x.campaign_id = c.id) AS rhuman,
        (SELECT count(*)::int FROM event_classifications k JOIN messages m ON m.id = k.message_id
           JOIN raw_events e ON e.id = k.event_id
           WHERE m.campaign_id = c.id AND e.type = 'click' AND k.class = 'likely_human') AS human
      FROM campaigns c`);
    expect(r.rows).toHaveLength(6);
    for (const row of r.rows) {
      expect(row.rollup).toBe(row.raw);
      expect(row.rhuman).toBe(row.human);
      expect(row.raw).toBeGreaterThan(0);
    }
  });

  it('simulated scanner traffic dominates raw clicks, as in real inboxes', async () => {
    const r = await env.pg.query<{ raw: number; human: number; auto: number }>(`
      SELECT sum(raw_clicks)::int AS raw, sum(human_clicks)::int AS human, sum(automated_clicks)::int AS auto
      FROM rollup_campaign_daily`);
    const { raw, human, auto } = r.rows[0]!;
    expect(auto).toBeGreaterThan(human);
    expect(human).toBeGreaterThan(0);
    expect(human / raw).toBeLessThan(0.4);
  });

  it('every event has a classification with reasons', async () => {
    const r = await env.pg.query<{ missing: number }>(`
      SELECT count(*)::int AS missing FROM raw_events e
      LEFT JOIN event_classifications k ON k.event_id = e.id WHERE k.event_id IS NULL`);
    expect(r.rows[0]!.missing).toBe(0);
  });

  it('seeds custom workflows with simulated history (Pharmacy nurture, Global nurture)', async () => {
    const r = await env.pg.query<{ name: string; status: string; enrolled: number; runs: number; sent: number; queued: number; human: number }>(`
      SELECT w.name, w.status,
        (SELECT count(*)::int FROM custom_workflow_enrollments e WHERE e.workflow_id = w.id) AS enrolled,
        (SELECT count(*)::int FROM custom_workflow_step_runs r WHERE r.workflow_id = w.id) AS runs,
        (SELECT count(*)::int FROM messages m WHERE m.custom_workflow_id = w.id AND m.status = 'accepted') AS sent,
        (SELECT count(*)::int FROM messages m WHERE m.custom_workflow_id = w.id AND m.status = 'queued') AS queued,
        (SELECT count(*)::int FROM messages m JOIN event_classifications k ON k.message_id = m.id
           WHERE m.custom_workflow_id = w.id AND k.class = 'likely_human') AS human
      FROM custom_workflows w JOIN organizations o ON o.id = w.organization_id WHERE o.slug = 'gempro' ORDER BY w.name`);
    const by = Object.fromEntries(r.rows.map((x) => [x.name, x]));
    expect(Object.keys(by)).toEqual(expect.arrayContaining(['Pharmacy nurture', 'Global nurture']));
    for (const n of ['Pharmacy nurture', 'Global nurture']) {
      expect(by[n]!.status).toBe('active');
      expect(by[n]!.enrolled).toBeGreaterThan(20);
      expect(by[n]!.runs).toBeGreaterThan(by[n]!.enrolled);
      expect(by[n]!.sent).toBeGreaterThan(10);
      expect(by[n]!.queued).toBe(0); // demo history never leaves emails for the worker to send
      expect(by[n]!.human).toBeGreaterThan(0);
    }
    // Nobody is in both nurture series at once, and only pharmacy-tagged people are in Pharmacy nurture.
    const overlap = await env.pg.query<{ n: number; wrong: number }>(`
      SELECT
        (SELECT count(*)::int FROM custom_workflow_enrollments a JOIN custom_workflow_enrollments b ON b.contact_id = a.contact_id AND b.id <> a.id
           JOIN custom_workflows wa ON wa.id = a.workflow_id JOIN custom_workflows wb ON wb.id = b.workflow_id
           WHERE wa.template_key = 'pharmacy_nurture' AND wb.template_key = 'global_nurture') AS n,
        (SELECT count(*)::int FROM custom_workflow_enrollments e JOIN custom_workflows w ON w.id = e.workflow_id JOIN contacts c ON c.id = e.contact_id
           WHERE w.template_key = 'pharmacy_nurture' AND NOT ('pharmacy' = ANY (c.tags))) AS wrong`);
    expect(overlap.rows[0]).toEqual({ n: 0, wrong: 0 });
    const q = await env.pg.query<{ n: number }>(`SELECT count(*)::int AS n FROM notifications WHERE kind = 'workflow_alert' AND status = 'queued'`);
    expect(q.rows[0]!.n).toBe(0);
  });
});
