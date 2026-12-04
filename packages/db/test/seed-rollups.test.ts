import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pgliteRunner } from '../src/runners';
import { seed } from '../src/seed';
import { freshDb } from './helpers';

let env: Awaited<ReturnType<typeof freshDb>>;

beforeAll(async () => {
  env = await freshDb();
  await seed(pgliteRunner(env.pg), env.db, { passwordHash: 'not-a-real-hash' });
}, 120_000);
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
});
