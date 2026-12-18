import { randomBytes, randomUUID } from 'node:crypto';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { PGlite } from '@electric-sql/pglite';
import { encryptSecret, migrate, pgliteRunner, verifyWebhookSignature, type Db } from '@signal/db';
import { drizzle } from 'drizzle-orm/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { deliverWebhooks, postWebhook, type PostResult } from '../src/webhooks';

const g = randomUUID(), org = randomUUID(), ep = randomUUID(), blocked = randomUUID();
const root = randomBytes(32);
const secret = 'whsec_test_secret';
let pg: PGlite;
let db: Db;
let server: Server;
let url = '';
const received: { headers: IncomingHttpHeaders; body: string }[] = [];
let reply = 200;

const q = async (s: string, p: unknown[] = []) => {
  await pg.exec('RESET ROLE');
  try { return (await pg.query<Record<string, unknown>>(s, p)).rows; } finally { await pg.exec('SET ROLE signal_app'); }
};
const delivery = async (endpoint: string) => {
  const id = randomUUID();
  await q(`INSERT INTO webhook_deliveries (id, organization_id, endpoint_id, event_id, event_type, payload)
           VALUES ($1, $2, $3, $4, 'lead.hot', $5)`, [id, org, endpoint, randomUUID(), JSON.stringify({ id: 'evt', type: 'lead.hot', data: { score: 90 } })]);
  return id;
};
const row = async (id: string) => (await q(`SELECT status, attempts, last_status_code, last_error, next_attempt_at, delivered_at FROM webhook_deliveries WHERE id = $1`, [id]))[0]!;

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => { received.push({ headers: req.headers, body }); res.statusCode = reply; res.end('ok'); });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  url = `http://localhost:${(server.address() as AddressInfo).port}/hook`;

  pg = new PGlite();
  await migrate(pgliteRunner(pg));
  db = drizzle(pg) as unknown as Db;
  await pg.query(`INSERT INTO groups (id, name) VALUES ($1, 'G')`, [g]);
  await pg.query(`INSERT INTO organizations (id, group_id, slug, name) VALUES ($1, $2, 'biz-a', 'A')`, [org, g]);
  await pg.query(`INSERT INTO webhook_endpoints (id, organization_id, url, events, secret_enc) VALUES ($1, $2, $3, ARRAY['lead.hot'], $4), ($5, $2, 'http://127.0.0.1:9/x', ARRAY['lead.hot'], $6)`,
    [ep, org, url, encryptSecret(secret, 'webhook', ep, root), blocked, encryptSecret(secret, 'webhook', blocked, root)]);
  await pg.exec('SET ROLE signal_app');
});
afterAll(async () => { await pg.close(); server.close(); });

describe('webhook delivery', () => {
  it('POSTs the payload signed with the endpoint secret and records the status code', async () => {
    reply = 204;
    const id = await delivery(ep);
    const s = await deliverWebhooks(db, org, { allowPrivate: true, keyRoot: root });
    expect(s).toEqual({ delivered: 1, failed: 0, retrying: 0 });
    const got = received.at(-1)!;
    expect(JSON.parse(got.body)).toMatchObject({ type: 'lead.hot', data: { score: 90 } });
    expect(got.headers['x-signal-event']).toBe('lead.hot');
    expect(verifyWebhookSignature(secret, got.body, String(got.headers['x-signal-signature']))).toBe(true);
    expect(verifyWebhookSignature('whsec_wrong', got.body, String(got.headers['x-signal-signature']))).toBe(false);
    expect(await row(id)).toMatchObject({ status: 'delivered', attempts: 1, last_status_code: 204 });
  });

  it('retries server errors with growing delays and gives up after 8 attempts', async () => {
    const id = await delivery(ep);
    let clock = Date.now();
    const calls: number[] = [];
    const failing = async (): Promise<PostResult> => { calls.push(clock); return { status: 503, error: null }; };
    const gaps: number[] = [];
    for (let i = 1; i <= 8; i++) {
      const s = await deliverWebhooks(db, org, { allowPrivate: true, keyRoot: root, now: () => new Date(clock) }, failing);
      const r = await row(id);
      expect(r.attempts).toBe(i);
      expect(r.last_status_code).toBe(503);
      if (i < 8) {
        expect(s.retrying).toBe(1);
        expect(r.status).toBe('pending');
        const next = new Date(r.next_attempt_at as string).getTime();
        gaps.push(next - clock);
        // Not due yet: nothing is sent early.
        expect((await deliverWebhooks(db, org, { allowPrivate: true, keyRoot: root, now: () => new Date(next - 1000) }, failing)).retrying).toBe(0);
        clock = next;
      } else {
        expect(s.failed).toBe(1);
        expect(r.status).toBe('failed');
      }
    }
    expect(calls).toHaveLength(8);
    expect(gaps[0]).toBe(30_000);
    for (let i = 1; i < gaps.length; i++) expect(gaps[i]!).toBeGreaterThanOrEqual(gaps[i - 1]!);
  });

  it('gives up at once on a 4xx other than 408/429', async () => {
    const id = await delivery(ep);
    await deliverWebhooks(db, org, { allowPrivate: true, keyRoot: root }, async () => ({ status: 410, error: null }));
    expect(await row(id)).toMatchObject({ status: 'failed', attempts: 1, last_status_code: 410 });
  });

  it('refuses private and loopback targets outside development (SSRF)', async () => {
    const id = await delivery(blocked);
    const n = received.length;
    await deliverWebhooks(db, org, { allowPrivate: false, keyRoot: root });
    const r = await row(id);
    expect(r.status).toBe('failed');
    expect(String(r.last_error)).toMatch(/refused/);
    expect(received.length).toBe(n);
    expect((await postWebhook(url, '{}', {}, { allowPrivate: false, timeoutMs: 2000 })).error).toMatch(/refused/);
    expect((await postWebhook('https://10.0.0.1/x', '{}', {}, { allowPrivate: false, timeoutMs: 2000 })).error).toMatch(/refused/);
  });
});
