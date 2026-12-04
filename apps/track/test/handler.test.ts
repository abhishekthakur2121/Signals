import { randomBytes, randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { classifyStoredEvent, migrate, pgliteRunner, withTenant, type Db } from '@signal/db';
import { signToken } from '@signal/engagement';
import { drizzle } from 'drizzle-orm/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { handle } from '../src/handler';

const secret = randomBytes(32).toString('base64');
const asn = { lookup: () => ({ asn: 2856, asnOrg: 'British Telecommunications PLC' }) };
const ids = { group: randomUUID(), org: randomUUID(), other: randomUUID(), domain: randomUUID(), mailbox: randomUUID(),
  campaign: randomUUID(), otherCampaign: randomUUID(), contact: randomUUID(), message: randomUUID(), link: randomUUID(), foreignLink: randomUUID(), jsLink: randomUUID(), xssLink: randomUUID() };
let pg: PGlite;
let db: Db;

beforeAll(async () => {
  pg = new PGlite();
  await migrate(pgliteRunner(pg));
  db = drizzle(pg) as unknown as Db;
  const q = (s: string, p: unknown[]) => pg.query(s, p);
  await q(`INSERT INTO groups (id, name) VALUES ($1,'G')`, [ids.group]);
  await q(`INSERT INTO organizations (id, group_id, slug, name, open_tracking_enabled) VALUES ($1,$3,'biz','Biz',true), ($2,$3,'other','Other',true)`, [ids.org, ids.other, ids.group]);
  await q(`INSERT INTO sending_domains (id, organization_id, domain) VALUES ($1,$2,'m.biz.test')`, [ids.domain, ids.org]);
  await q(`INSERT INTO mailboxes (id, organization_id, domain_id, address, display_name, provider) VALUES ($1,$2,$3,'a@m.biz.test','A','google')`, [ids.mailbox, ids.org, ids.domain]);
  await q(`INSERT INTO campaigns (id, organization_id, name, status) VALUES ($1,$3,'C','sending'), ($2,$3,'C2','sending')`, [ids.campaign, ids.otherCampaign, ids.org]);
  await q(`INSERT INTO contacts (id, organization_id, email, email_normalized) VALUES ($1,$2,'x@corp.test','x@corp.test')`, [ids.contact, ids.org]);
  await q(`INSERT INTO messages (id, organization_id, campaign_id, contact_id, mailbox_id, idempotency_key, message_id_header, status, accepted_at)
           VALUES ($1,$2,$3,$4,$5,'k1','<k1@t>','accepted', now() - interval '3 hours')`, [ids.message, ids.org, ids.campaign, ids.contact, ids.mailbox]);
  await q(`INSERT INTO links (id, organization_id, campaign_id, url, label) VALUES ($1,$3,$4,'https://biz.example/pricing','Pricing'), ($2,$3,$5,'https://evil.example','Other')`,
    [ids.link, ids.foreignLink, ids.org, ids.campaign, ids.otherCampaign]);
  await q(`INSERT INTO links (id, organization_id, campaign_id, url, label) VALUES ($1,$2,$3,$4,'Tricky')`,
    [ids.xssLink, ids.org, ids.campaign, 'https://biz.example/?q="></a><script>alert(1)</script>']);
  await pg.exec('SET ROLE signal_app');
});
afterAll(() => pg.close());

const req = (path: string, method = 'GET', body?: string) => ({
  method, path, ip: '86.142.31.207', body,
  headers: { 'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15 Version/17.5 Safari/605.1.15', 'accept-language': 'en-GB' },
});
const deps = () => ({ db, secret, asn });

describe('tracking edge', () => {
  it('records a click and serves the landing page; its browser check makes the click genuine', async () => {
    const t = signToken({ o: ids.org, m: ids.message, l: ids.link, k: 'c' }, secret);
    const r = await handle(req(`/c/${t}`), deps());
    expect(r.status).toBe(200);
    const html = String(r.body);
    expect(html).toContain('var u="https://biz.example/pricing"');
    expect(html).toContain('<meta http-equiv="refresh" content="0;url=https://biz.example/pricing">');
    const nonce = /script-src 'nonce-([^']+)'/.exec(r.headers['Content-Security-Policy']!)?.[1];
    expect(html).toContain(`<script nonce="${nonce}">`);
    const report = /r="([^"]+)"/.exec(html)?.[1];
    expect(report).toBeTruthy();
    expect((await handle(req(report!, 'GET'), deps())).status).toBe(405);
    expect((await handle(req(report!, 'POST', '{"w":false}'), deps())).status).toBe(204);
    expect((await handle(req(report!, 'POST', '{"w":true}'), deps())).status).toBe(204); // first report wins
    const ev = await withTenant(db, { userId: null, groupId: null, orgIds: [ids.org] }, (tx) =>
      tx.execute('SELECT e.id, e.asn_org, (SELECT count(*)::int FROM outbox) AS outbox FROM raw_events e' as never));
    const rows = (ev as unknown as { rows: { id: string; asn_org: string; outbox: number }[] }).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.asn_org).toBe('British Telecommunications PLC');
    expect(rows[0]!.outbox).toBe(1);

    // the worker's classification path on the stored event
    const c = await withTenant(db, { userId: null, groupId: null, orgIds: [ids.org] }, (tx) => classifyStoredEvent(tx, rows[0]!.id));
    expect(c?.classification.class).toBe('likely_human');
    expect(c?.classification.reasons.map((x) => x.rule)).toContain('browser_check_passed');
    expect(c?.campaignId).toBe(ids.campaign);
  });

  it('link checkers sending HEAD get a plain redirect', async () => {
    const t = signToken({ o: ids.org, m: ids.message, l: ids.link, k: 'c' }, secret);
    const r = await handle(req(`/c/${t}`, 'HEAD'), deps());
    expect(r.status).toBe(302);
    expect(r.headers.Location).toBe('https://biz.example/pricing');
  });

  it('a browser-check report cannot be forged for another event', async () => {
    const v = signToken({ o: ids.org, m: ids.message, e: randomUUID(), k: 'v' }, secret);
    expect((await handle(req(`/v/${v}`, 'POST', '{"w":false}'), deps())).status).toBe(404);
  });

  it('escapes hostile URLs in the landing page', async () => {
    const t = signToken({ o: ids.org, m: ids.message, l: ids.xssLink, k: 'c' }, secret);
    const html = String((await handle(req(`/c/${t}`), deps())).body);
    expect(html).not.toContain('<script>alert(1)');
    expect(html.match(/<script/g)).toHaveLength(1);
  });

  it('rejects tampered tokens without revealing anything', async () => {
    const t = signToken({ o: ids.org, m: ids.message, l: ids.link, k: 'c' }, secret);
    expect((await handle(req(`/c/${t.slice(0, -2)}xx`), deps())).status).toBe(404);
    expect((await handle(req(`/o/${t}`), deps())).status).toBe(404); // kind mismatch
  });

  it('never redirects to a link from another campaign (no open redirect)', async () => {
    const t = signToken({ o: ids.org, m: ids.message, l: ids.foreignLink, k: 'c' }, secret);
    expect((await handle(req(`/c/${t}`), deps())).status).toBe(404);
  });

  it('cannot record into another business even with a valid-looking token for it', async () => {
    const t = signToken({ o: ids.other, m: ids.message, l: ids.link, k: 'c' }, secret);
    expect((await handle(req(`/c/${t}`), deps())).status).toBe(404);
  });

  it('serves a pixel for opens', async () => {
    const t = signToken({ o: ids.org, m: ids.message, k: 'o' }, secret);
    const r = await handle(req(`/o/${t}.gif`), deps());
    expect(r.status).toBe(200);
    expect(r.headers['Content-Type']).toBe('image/gif');
  });

  it('unsubscribe: GET only asks, POST applies and is idempotent', async () => {
    const t = signToken({ o: ids.org, m: ids.message, k: 'u' }, secret);
    const status = async () => (await pg.query<{ status: string }>(`SELECT status FROM contacts WHERE id = $1`, [ids.contact])).rows[0]?.status;
    await pg.exec('RESET ROLE');
    expect(await status()).toBe('active');
    await pg.exec('SET ROLE signal_app');
    expect((await handle(req(`/u/${t}`), deps())).status).toBe(200);
    await pg.exec('RESET ROLE');
    expect(await status()).toBe('active');
    await pg.exec('SET ROLE signal_app');
    expect((await handle(req(`/u/${t}`, 'POST'), deps())).status).toBe(200);
    expect((await handle(req(`/u/${t}`, 'POST'), deps())).status).toBe(200);
    await pg.exec('RESET ROLE');
    expect(await status()).toBe('unsubscribed');
    const sup = await pg.query<{ n: number }>(`SELECT count(*)::int AS n FROM suppressions WHERE organization_id = $1`, [ids.org]);
    expect(sup.rows[0]!.n).toBe(1);
    await pg.exec('SET ROLE signal_app');
  });
});
