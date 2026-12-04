import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { migrate, pgliteRunner, type Db } from '@signal/db';
import { drizzle } from 'drizzle-orm/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CLICK_CLASSIFY_DELAY_MS, ensurePartitions, relayOutbox, scrubNetworkData, runClassify, runRollup, runUnsubscribed, sweepUnclassified, type QueuedJob } from '../src/jobs';

const id = () => randomUUID();
const g = id(), a = id(), b = id(), dom = id(), mb = id(), camp = id(), contact = id(), msg = id(), queued = id(), link = id();
const ev1 = id(), ev2 = id();
let pg: PGlite;
let db: Db;
const owner = async <T>(fn: () => Promise<T>) => { await pg.exec('RESET ROLE'); try { return await fn(); } finally { await pg.exec('SET ROLE signal_app'); } };

beforeAll(async () => {
  pg = new PGlite();
  await migrate(pgliteRunner(pg));
  db = drizzle(pg) as unknown as Db;
  const q = (s: string, p: unknown[] = []) => pg.query(s, p);
  await q(`INSERT INTO groups (id, name) VALUES ($1,'G')`, [g]);
  await q(`INSERT INTO organizations (id, group_id, slug, name) VALUES ($1,$3,'biz-a','A'), ($2,$3,'biz-b','B')`, [a, b, g]);
  await q(`INSERT INTO sending_domains (id, organization_id, domain) VALUES ($1,$2,'m.a.test')`, [dom, a]);
  await q(`INSERT INTO mailboxes (id, organization_id, domain_id, address, display_name, provider) VALUES ($1,$2,$3,'x@m.a.test','X','google')`, [mb, a, dom]);
  await q(`INSERT INTO campaigns (id, organization_id, name, status) VALUES ($1,$2,'C','sending')`, [camp, a]);
  await q(`INSERT INTO contacts (id, organization_id, email, email_normalized) VALUES ($1,$2,'p@corp.test','p@corp.test')`, [contact, a]);
  await q(`INSERT INTO messages (id, organization_id, campaign_id, contact_id, mailbox_id, idempotency_key, message_id_header, status, accepted_at)
           VALUES ($1,$3,$4,$5,$6,'k1','<k1@t>','accepted', now() - interval '1 day'),
                  ($2,$3,$4,$5,$6,'k2','<k2@t>','queued', NULL)`, [msg, queued, a, camp, contact, mb]);
  await q(`INSERT INTO links (id, organization_id, campaign_id, url, label) VALUES ($1,$2,$3,'https://a.example','A')`, [link, a, camp]);
  const ua = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0 Safari/537.36';
  await q(`INSERT INTO raw_events (id, organization_id, message_id, link_id, type, occurred_at, ip, user_agent, http_method, accept_language, asn, asn_org, headers)
           VALUES ($1,$3,$4,$5,'click', now() - interval '2 hours', '86.1.2.3', $6, 'GET', 'en-GB', 5089, 'Virgin Media Limited', '{}'),
                  ($2,$3,$4,$5,'click', now() - interval '1 hour',  '86.1.2.3', $6, 'GET', 'en-GB', 5089, 'Virgin Media Limited', '{}')`,
    [ev1, ev2, a, msg, link, ua]);
  await q(`INSERT INTO outbox (organization_id, topic, payload) VALUES ($1,'event.classify',$2), ($3,'event.classify','{"eventId":"00000000-0000-4000-8000-000000000000"}')`,
    [a, JSON.stringify({ eventId: ev1 }), b]);
  await pg.exec('SET ROLE signal_app');
});
afterAll(() => pg.close());

describe('worker jobs', () => {
  it('relays the outbox once per row, per business, with stable job ids', async () => {
    const got: QueuedJob[] = [];
    expect(await relayOutbox(db, async (j) => { got.push(...j); })).toBe(2);
    expect(got.map((j) => j.orgId).sort()).toEqual([a, b].sort());
    expect(got.every((j) => /^outbox-\d+$/.test(j.jobId))).toBe(true);
    expect(await relayOutbox(db, async (j) => { got.push(...j); })).toBe(0);
  });

  it('delays click classification so the browser check can arrive first', async () => {
    await owner(() => pg.query(`INSERT INTO outbox (organization_id, topic, payload) VALUES ($1,'event.classify',$2)`, [a, JSON.stringify({ eventId: ev2, kind: 'click' })]));
    const got: QueuedJob[] = [];
    await relayOutbox(db, async (j) => { got.push(...j); });
    expect(got).toHaveLength(1);
    expect(got[0]!.delayMs).toBe(CLICK_CLASSIFY_DELAY_MS);
  });

  it('retention job runs as a system job', async () => {
    expect(await scrubNetworkData(db)).toBe(0); // seeded events are recent
  });

  it('rolls back the relay if the queue is unavailable', async () => {
    await owner(() => pg.query(`INSERT INTO outbox (organization_id, topic, payload) VALUES ($1,'event.classify','{}')`, [a]));
    await expect(relayOutbox(db, async () => { throw new Error('redis down'); })).rejects.toThrow('redis down');
    expect(await relayOutbox(db, async () => {})).toBe(1);
  });

  it('classifies an event and schedules a debounced rollup for its campaign', async () => {
    const next = await runClassify(db, a, { eventId: ev1 });
    expect(next).toMatchObject({ topic: 'campaign.rollup', jobId: `rollup-${camp}` });
    // the event belongs to business A; classifying it in B's scope finds nothing
    expect(await runClassify(db, b, { eventId: ev2 })).toBeNull();
    await expect(runClassify(db, a, { eventId: "1' OR '1'='1" })).rejects.toThrow('Invalid payload');
  });

  it('sweeps events whose job was lost, then rollups reflect them', async () => {
    const follow = await sweepUnclassified(db, 0);
    expect(follow.map((j) => j.jobId)).toEqual([`rollup-${camp}`]);
    await runRollup(db, a, { campaignId: camp });
    const r = await owner(() => pg.query<{ raw: number }>(`SELECT sum(raw_clicks)::int AS raw FROM rollup_campaign_daily WHERE campaign_id = $1`, [camp]));
    expect(r.rows[0]!.raw).toBe(2);
    expect(await sweepUnclassified(db, 0)).toEqual([]);
  });

  it('blocks queued messages after an unsubscribe', async () => {
    expect(await runUnsubscribed(db, a, { contactId: contact })).toBe(1);
    const r = await owner(() => pg.query<{ status: string; blocked_reason: string }>(`SELECT status, blocked_reason FROM messages WHERE id = $1`, [queued]));
    expect(r.rows[0]).toEqual({ status: 'blocked', blocked_reason: 'unsubscribed' });
  });

  it('creates future raw_events partitions idempotently', async () => {
    const now = new Date(Date.UTC(2031, 0, 15));
    await ensurePartitions(db, now);
    await ensurePartitions(db, now);
    const r = await owner(() => pg.query<{ n: number }>(`SELECT count(*)::int AS n FROM pg_class WHERE relname IN ('raw_events_2031_01','raw_events_2031_02','raw_events_2031_03')`));
    expect(r.rows[0]!.n).toBe(3);
  });
});
