import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  assignAbVariants, decideAbWinners, deferOutsideSendWindow, domainsToCheck, getDeliverabilitySettings, runAutoPause, saveDnsReport,
  variantReport, type DnsReport,
} from '../src/deliverability';
import { checkEligibility } from '../src/eligibility';
import { rowsOf, withTenant } from '../src/tenant';
import { asApp, asOwner, freshDb, pgError } from './helpers';

let env: Awaited<ReturnType<typeof freshDb>>;
const group = randomUUID(), org = randomUUID(), other = randomUUID(), third = randomUUID(), owner = randomUUID();
const domain = randomUUID(), mailbox = randomUUID(), mailbox2 = randomUUID();
const ctx = { userId: null, groupId: group, orgIds: [org] };
const tx = <T>(fn: Parameters<typeof withTenant<T>>[2]) => withTenant(env.db, ctx, fn);
const q = async (text: string, params: unknown[] = []) => { await asOwner(env.pg); const r = await env.pg.query(text, params); await asApp(env.pg); return r.rows as Record<string, unknown>[]; };

async function campaign(over: Record<string, unknown> = {}, mb = mailbox) {
  const id = randomUUID();
  await q(`INSERT INTO campaigns (id, organization_id, name, status, domain_id, mailbox_id, started_at, send_window, subject_variants, ab_test_pct, ab_wait_hours)
           VALUES ($1, $2, $3, 'sending', $4, $5, now(), $6, $7, $8, $9)`,
  [id, org, over.name ?? 'C', domain, mb, over.send_window ? JSON.stringify(over.send_window) : null, over.subject_variants ?? null, over.ab_test_pct ?? null, over.ab_wait_hours ?? 4]);
  return id;
}
async function messages(campaignId: string, n: number, over: { status?: string; acceptedAgo?: string; tz?: string | null; mb?: string } = {}) {
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    const contact = randomUUID(), id = randomUUID();
    await q(`INSERT INTO contacts (id, organization_id, email, email_normalized, recipient_type, lawful_basis, timezone)
             VALUES ($1, $2, $3, $3, 'corporate', 'legitimate_interests', $4)`, [contact, org, `${contact}@corp.test`, over.tz ?? null]);
    await q(`INSERT INTO messages (id, organization_id, campaign_id, contact_id, mailbox_id, idempotency_key, message_id_header, status, accepted_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, CASE WHEN $9::text IS NULL THEN NULL ELSE now() - $9::interval END)`,
    [id, org, campaignId, contact, over.mb ?? mailbox, `k-${id}`, `<${id}@t>`, over.status ?? 'queued', over.acceptedAgo ?? null]);
    ids.push(id);
  }
  return ids;
}

beforeAll(async () => {
  env = await freshDb();
  const { pg } = env;
  await pg.query(`INSERT INTO groups (id, name) VALUES ($1, 'G')`, [group]);
  await pg.query(`INSERT INTO organizations (id, group_id, slug, name) VALUES ($1, $2, 'biz', 'Biz'), ($3, $2, 'other', 'Other'), ($4, $2, 'third', 'Third')`, [org, group, other, third]);
  await pg.query(`INSERT INTO users (id, group_id, email, name, password_hash) VALUES ($1, $2, 'owner@biz.test', 'O', 'x')`, [owner, group]);
  await pg.query(`INSERT INTO memberships (user_id, organization_id, role) VALUES ($1, $2, 'owner')`, [owner, org]);
  await pg.query(`INSERT INTO sending_domains (id, organization_id, domain) VALUES ($1, $2, 'mail.biz.test')`, [domain, org]);
  await pg.query(`INSERT INTO mailboxes (id, organization_id, domain_id, address, display_name, provider, daily_limit, warmup_start_date, warmup_start_volume)
                  VALUES ($1, $3, $4, 'sam@mail.biz.test', 'Sam', 'google', 50, NULL, 20),
                         ($2, $3, $4, 'warm@mail.biz.test', 'Warm', 'smtp', 50, current_date, 2)`, [mailbox, mailbox2, org, domain]);
  await pg.query(`INSERT INTO deliverability_settings (organization_id, timezone, auto_pause) VALUES ($1, 'Europe/London', false), ($2, 'UTC', true)`, [org, other]);
  await asApp(pg);
});
afterAll(() => env.pg.close());

describe('warm-up in the pre-send check', () => {
  it("limits a warming mailbox to today's ramp value, below its daily limit", async () => {
    const c = await campaign({}, mailbox2);
    await messages(c, 2, { status: 'accepted', acceptedAgo: '1 minute', mb: mailbox2 });
    const [next] = await messages(c, 1, { mb: mailbox2 });
    expect(await tx((t) => checkEligibility(t, next!))).toEqual({ ok: false, reason: 'daily_limit_reached' });
    await q(`UPDATE mailboxes SET warmup_start_date = NULL WHERE id = $1`, [mailbox2]);
    expect(await tx((t) => checkEligibility(t, next!))).toEqual({ ok: true });
  });
});

describe('send windows', () => {
  const office = { days: [1, 2, 3, 4, 5], start: '09:00', end: '17:00' };
  it('defers outside the recipient-local window to the next start, using the contact zone', async () => {
    const c = await campaign({ send_window: office });
    const [ny] = await messages(c, 1, { tz: 'America/New_York' });
    // Wed 2026-06-10 10:00Z = 06:00 in New York → 09:00 EDT = 13:00Z
    expect(await tx((t) => deferOutsideSendWindow(t, org, ny!, new Date('2026-06-10T10:00:00Z')))).toBe(true);
    const [r] = await tx(async (t) => rowsOf<{ s: string }>(await t.execute(sql`SELECT to_char(scheduled_for AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI') AS s FROM messages WHERE id = ${ny!}`)));
    expect(r?.s).toBe('2026-06-10T13:00');
  });
  it('falls back to the business zone, and sends now inside the window', async () => {
    const c = await campaign({ send_window: office });
    const [m] = await messages(c, 1, { tz: null });
    expect(await tx((t) => deferOutsideSendWindow(t, org, m!, new Date('2026-06-10T10:00:00Z')))).toBe(false); // 11:00 London
    const plain = await campaign();
    const [p] = await messages(plain, 1);
    expect(await tx((t) => deferOutsideSendWindow(t, org, p!, new Date('2026-06-13T03:00:00Z')))).toBe(false); // no window
  });
});

describe('A/B subject tests', () => {
  it('splits, holds the remainder, then releases it with the best genuine-click variant', async () => {
    const c = await campaign({ subject_variants: ['Subject A', 'Subject B'], ab_test_pct: 20, ab_wait_hours: 4 });
    await messages(c, 20);
    const r = await tx((t) => assignAbVariants(t, org, c));
    expect(r).toEqual({ assigned: 4, held: 16 });
    expect(await tx((t) => assignAbVariants(t, org, c))).toEqual({ assigned: 0, held: 0 }); // idempotent

    const test = await tx(async (t) => rowsOf<{ id: string; ab_variant: number }>(await t.execute(sql`
      SELECT id, ab_variant FROM messages WHERE campaign_id = ${c} AND ab_variant IS NOT NULL ORDER BY ab_variant`)));
    expect(test.map((x) => x.ab_variant)).toEqual([0, 0, 1, 1]);
    const held = await tx(async (t) => rowsOf<{ n: number }>(await t.execute(sql`
      SELECT count(*)::int AS n FROM messages WHERE campaign_id = ${c} AND ab_variant IS NULL AND scheduled_for = 'infinity'`)));
    expect(held[0]?.n).toBe(16);

    // Not due while test mail is still queued.
    expect(await tx((t) => decideAbWinners(t, org, 1, new Date()))).toBe(0);
    await q(`UPDATE messages SET status = 'accepted', accepted_at = now() - interval '5 hours' WHERE campaign_id = $1 AND ab_variant IS NOT NULL`, [c]);
    // One genuine click on a variant-1 email, one bot click on a variant-0 email.
    const v1 = test.find((x) => x.ab_variant === 1)!.id, v0 = test.find((x) => x.ab_variant === 0)!.id;
    for (const [mid, cls] of [[v1, 'likely_human'], [v0, 'known_automated']] as const) {
      const ev = randomUUID();
      await q(`INSERT INTO raw_events (id, organization_id, message_id, type, occurred_at) VALUES ($1, $2, $3, 'click', now())`, [ev, org, mid]);
      await q(`INSERT INTO event_classifications (event_id, occurred_at, organization_id, message_id, ruleset_version, class, reasons)
               SELECT id, occurred_at, organization_id, message_id, 1, $2, '[]' FROM raw_events WHERE id = $1`, [ev, cls]);
    }
    const report = await tx((t) => variantReport(t, org, c, 1));
    expect(report.map((x) => [x.subject, x.sent, x.genuineClicks])).toEqual([['Subject A', 2, 0], ['Subject B', 2, 1]]);

    expect(await tx((t) => decideAbWinners(t, org, 1, new Date()))).toBe(1);
    const after = await tx(async (t) => rowsOf<{ ab_winner: number; released: number }>(await t.execute(sql`
      SELECT cp.ab_winner, (SELECT count(*)::int FROM messages m WHERE m.campaign_id = cp.id AND m.ab_variant = 1 AND m.scheduled_for IS NULL AND m.status = 'queued') AS released
      FROM campaigns cp WHERE cp.id = ${c}`)));
    expect(after[0]).toEqual({ ab_winner: 1, released: 16 });
  });
});

describe('auto-pause', () => {
  it('is configurable: off means nothing is paused', async () => {
    const c = await campaign({ name: 'Off' });
    const ids = await messages(c, 60, { status: 'accepted', acceptedAgo: '1 hour' });
    await q(`UPDATE messages SET bounce_type = 'hard', status = 'failed' WHERE id = ANY ($1::uuid[])`, [ids.slice(0, 10)]);
    expect(await tx((t) => runAutoPause(t, org, new Date()))).toEqual({ campaigns: [], mailboxes: [] });
    await q(`UPDATE campaigns SET status = 'completed' WHERE id = $1`, [c]);
    await q(`UPDATE messages SET accepted_at = now() - interval '30 days' WHERE campaign_id = $1`, [c]); // outside the mailbox window
  });

  it('pauses a campaign over 5% hard bounces after 50 sends, with an alert and an email to the owner', async () => {
    await q(`UPDATE deliverability_settings SET auto_pause = true WHERE organization_id = $1`, [org]);
    expect((await tx((t) => getDeliverabilitySettings(t, org))).autoPause).toBe(true);
    const c = await campaign({ name: 'Bouncy' });
    const ids = await messages(c, 60, { status: 'accepted', acceptedAgo: '1 hour' });
    await q(`UPDATE messages SET bounce_type = 'hard' WHERE id = ANY ($1::uuid[])`, [ids.slice(0, 4)]);

    const r = await tx((t) => runAutoPause(t, org, new Date(), 'https://app.test'));
    expect(r.campaigns.map((x) => [x.id, x.breach.metric])).toEqual([[c, 'bounce']]);
    expect(r.mailboxes.map((x) => x.id)).toEqual([mailbox]); // same mail, same rate over the rolling window

    const [cp] = await tx(async (t) => rowsOf<{ status: string; paused_reason: string }>(await t.execute(sql`SELECT status, paused_reason FROM campaigns WHERE id = ${c}`)));
    expect(cp?.status).toBe('paused');
    expect(cp?.paused_reason).toMatch(/Hard bounce rate 6\.7% \(4 of 60\)/);
    const alerts = await tx(async (t) => rowsOf<{ source: string; severity: string }>(await t.execute(sql`
      SELECT source, severity FROM deliverability_alerts WHERE resolved_at IS NULL ORDER BY source`)));
    expect(alerts).toEqual([{ source: 'auto_pause_campaign', severity: 'critical' }, { source: 'auto_pause_mailbox', severity: 'critical' }]);
    const notes = await tx(async (t) => rowsOf<{ to_email: string; kind: string; text_body: string }>(await t.execute(sql`SELECT to_email, kind, text_body FROM notifications`)));
    expect(notes).toHaveLength(2);
    expect(notes[0]).toMatchObject({ to_email: 'owner@biz.test', kind: 'deliverability_alert' });
    expect(notes[0]!.text_body).toContain('https://app.test/b/biz/deliverability');

    // Running again does not duplicate anything.
    expect(await tx((t) => runAutoPause(t, org, new Date()))).toEqual({ campaigns: [], mailboxes: [] });
  });

  it('after a resume, only mail sent since the resume counts', async () => {
    await q(`UPDATE campaigns SET status = 'sending', paused_reason = NULL, safety_reset_at = now() WHERE paused_reason IS NOT NULL`);
    await q(`UPDATE mailboxes SET status = 'active', paused_reason = NULL, safety_reset_at = now() WHERE paused_reason IS NOT NULL`);
    expect(await tx((t) => runAutoPause(t, org, new Date()))).toEqual({ campaigns: [], mailboxes: [] });
  });
});

describe('DNS results', () => {
  const report = (status: 'pass' | 'fail'): DnsReport => {
    const c = { status, summary: 's', fix: status === 'fail' ? 'Publish it.' : null, records: [] };
    return { domain: 'mail.biz.test', checkedAt: new Date().toISOString(), spf: c, dkim: { ...c, selector: 'google' }, dmarc: { ...c, policy: null }, mx: c };
  };
  it('stores the result and keeps one open alert per failing domain until it passes', async () => {
    const [d] = await tx((t) => domainsToCheck(t, org));
    expect(d).toMatchObject({ id: domain, domain: 'mail.biz.test' });
    expect(d!.providers.sort()).toEqual(['google', 'smtp']);
    await tx((t) => saveDnsReport(t, org, domain, report('fail')));
    await tx((t) => saveDnsReport(t, org, domain, report('fail')));
    const open = () => tx(async (t) => rowsOf<{ title: string }>(await t.execute(sql`SELECT title FROM deliverability_alerts WHERE source = 'dns' AND resolved_at IS NULL`)));
    expect(await open()).toEqual([{ title: 'DNS check failing: SPF, DKIM, DMARC, MX' }]);
    expect(await tx((t) => domainsToCheck(t, org, { maxAgeHours: 24 }))).toEqual([]); // just checked
    await tx((t) => saveDnsReport(t, org, domain, report('pass')));
    expect(await open()).toEqual([]);
    const [row] = await tx(async (t) => rowsOf<{ spf_status: string; mx_status: string; dns_results: unknown }>(await t.execute(sql`SELECT spf_status, mx_status, dns_results FROM sending_domains WHERE id = ${domain}`)));
    expect(row).toMatchObject({ spf_status: 'pass', mx_status: 'pass' });
  });
});

describe('isolation', () => {
  it("one business cannot read or write another's deliverability settings", async () => {
    const rows = await tx(async (t) => rowsOf<{ organization_id: string }>(await t.execute(sql`SELECT organization_id FROM deliverability_settings`)));
    expect(rows.map((r) => r.organization_id)).toEqual([org]);
    expect(await pgError(tx((t) => t.execute(sql`INSERT INTO deliverability_settings (organization_id) VALUES (${third})`)))).toMatch(/row-level security/);
  });
});
