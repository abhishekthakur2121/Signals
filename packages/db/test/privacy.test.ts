import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { classifyStoredEvent } from '../src/classify-event';
import { emailHash } from '../src/email';
import { rowsOf, withTenant } from '../src/tenant';
import { asApp, asOwner, freshDb, pgError } from './helpers';

let env: Awaited<ReturnType<typeof freshDb>>;
const id = () => randomUUID();
const g = id(), a = id(), b = id(), dom = id(), mb = id(), camp = id(), contact = id(), other = id(), msg = id();
const evOld = id(), evNew = id(), evBot = id(), link = id();
const ctxA = { userId: null, groupId: g, orgIds: [a] };
const ctxB = { userId: null, groupId: g, orgIds: [b] };

beforeAll(async () => {
  env = await freshDb();
  const q = (s: string, p: unknown[] = []) => env.pg.query(s, p);
  await q(`INSERT INTO groups (id, name) VALUES ($1,'G')`, [g]);
  await q(`INSERT INTO organizations (id, group_id, slug, name) VALUES ($1,$3,'biz-a','A'), ($2,$3,'biz-b','B')`, [a, b, g]);
  await q(`INSERT INTO sending_domains (id, organization_id, domain) VALUES ($1,$2,'m.a.test')`, [dom, a]);
  await q(`INSERT INTO mailboxes (id, organization_id, domain_id, address, display_name, provider) VALUES ($1,$2,$3,'x@m.a.test','X','google')`, [mb, a, dom]);
  await q(`INSERT INTO campaigns (id, organization_id, name, status) VALUES ($1,$2,'C','sending')`, [camp, a]);
  await q(`INSERT INTO contacts (id, organization_id, email, email_normalized, first_name, last_name, company, consent_evidence)
           VALUES ($1,$3,'Pat@Corp.test','pat@corp.test','Pat','Lee','Corp','{"form":"x"}'),
                  ($2,$3,'kim@corp.test','kim@corp.test','Kim',NULL,NULL,NULL)`, [contact, other, a]);
  await q(`INSERT INTO messages (id, organization_id, campaign_id, contact_id, mailbox_id, idempotency_key, message_id_header, status, accepted_at)
           VALUES ($1,$2,$3,$4,$5,'k1','<k1@t>','accepted', now() - interval '200 days')`, [msg, a, camp, contact, mb]);
  await q(`INSERT INTO links (id, organization_id, campaign_id, url, label) VALUES ($1,$2,$3,'https://a.example','A')`, [link, a, camp]);
  const ua = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36';
  await q(`INSERT INTO raw_events (id, organization_id, message_id, link_id, type, occurred_at, ip, user_agent, http_method, accept_language, asn_org, browser_check_served)
           VALUES ($1,$4,$5,$6,'click', now() - interval '120 days', '86.1.2.3', $7, 'GET', 'en-GB', 'Virgin Media Limited', true),
                  ($2,$4,$5,$6,'click', now() - interval '1 day',    '86.1.2.3', $7, 'GET', 'en-GB', 'Virgin Media Limited', true),
                  ($3,$4,$5,$6,'click', now() - interval '1 day',    '86.9.9.9', $7, 'GET', 'en-GB', 'Virgin Media Limited', true)`,
    [evOld, evNew, evBot, a, msg, link, ua]);
  await q(`INSERT INTO click_checks (event_id, organization_id, automation_flag) VALUES ($1,$3,false), ($2,$3,true)`, [evNew, evBot, a]);
  await asApp(env.pg);
});
afterAll(() => env.pg.close());

describe('genuine clicks (v2) from stored data', () => {
  it('uses the landing-page browser check stored for each click', async () => {
    const [human, silent, bot] = await withTenant(env.db, ctxA, async (tx) => [
      await classifyStoredEvent(tx, evNew), await classifyStoredEvent(tx, evOld), await classifyStoredEvent(tx, evBot)]);
    expect(human?.classification.reasons.map((r) => r.rule)).toContain('browser_check_passed');
    expect(silent?.classification.reasons.map((r) => r.rule)).toContain('browser_check_missing');
    expect(silent?.classification.class).not.toBe('likely_human');
    expect(bot?.classification.class).toBe('known_automated');
  });

  it('click checks are append-only and tenant isolated', async () => {
    expect(await pgError(withTenant(env.db, ctxA, (tx) => tx.execute(sql`UPDATE click_checks SET automation_flag = false`)))).toMatch(/permission denied/);
    const seen = await withTenant(env.db, ctxB, async (tx) => rowsOf(await tx.execute(sql`SELECT * FROM click_checks`)));
    expect(seen).toHaveLength(0);
  });
});

describe('UK GDPR', () => {
  it('retention: strips IP and user agent from events older than the business window, keeps the event', async () => {
    const n = await withTenant(env.db, { userId: null, groupId: null, orgIds: [] }, async (tx) =>
      rowsOf<{ n: number }>(await tx.execute(sql`SELECT scrub_expired_network_data() AS n`))[0]!.n);
    expect(n).toBe(1);
    await asOwner(env.pg);
    const r = await env.pg.query<{ id: string; ip: string | null; user_agent: string | null }>(`SELECT id, ip, user_agent FROM raw_events ORDER BY occurred_at`);
    await asApp(env.pg);
    expect(r.rows).toHaveLength(3);
    expect(r.rows[0]).toMatchObject({ id: evOld, ip: null, user_agent: null });
    expect(r.rows[1]!.ip).not.toBeNull();
  });

  it('erasure is refused for a business outside the caller scope', async () => {
    expect(await pgError(withTenant(env.db, ctxB, (tx) => tx.execute(sql`SELECT * FROM erase_contact(${a}, ${contact})`)))).toMatch(/not in scope/);
  });

  it('erasure removes personal data, keeps a suppression so they are never emailed again', async () => {
    const [r] = await withTenant(env.db, ctxA, async (tx) =>
      rowsOf<{ events_scrubbed: number }>(await tx.execute(sql`SELECT * FROM erase_contact(${a}, ${contact})`)));
    expect(r!.events_scrubbed).toBe(3);
    await asOwner(env.pg);
    const c = await env.pg.query(`SELECT email, first_name, last_name, company, consent_evidence, status FROM contacts WHERE id = $1`, [contact]);
    const ev = await env.pg.query(`SELECT count(*)::int AS n FROM raw_events WHERE message_id = $1 AND (ip IS NOT NULL OR user_agent IS NOT NULL)`, [msg]);
    const sup = await env.pg.query<{ reason: string; email_hash: Uint8Array }>(`SELECT reason, email_hash FROM suppressions WHERE organization_id = $1`, [a]);
    const kim = await env.pg.query(`SELECT email, status FROM contacts WHERE id = $1`, [other]);
    await asApp(env.pg);
    expect(c.rows[0]).toEqual({ email: `erased:${contact}`, first_name: null, last_name: null, company: null, consent_evidence: null, status: 'erased' });
    expect(ev.rows[0]).toEqual({ n: 0 });
    expect(sup.rows).toHaveLength(1);
    expect(sup.rows[0]!.reason).toBe('erasure');
    expect(Buffer.from(sup.rows[0]!.email_hash).equals(emailHash('pat@corp.test'))).toBe(true);
    expect(kim.rows[0]).toEqual({ email: 'kim@corp.test', status: 'active' });
  });

  it('erasing twice is harmless', async () => {
    await withTenant(env.db, ctxA, (tx) => tx.execute(sql`SELECT * FROM erase_contact(${a}, ${contact})`));
  });
});
