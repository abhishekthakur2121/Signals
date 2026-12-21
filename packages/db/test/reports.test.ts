import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  aggregate, bucketKeys, createSavedReport, createSchedule, DEFAULT_REPORT, fmtDelta, funnel, leadsReport, listSavedReports,
  metricValue, nextRunAt, parseReportConfig, parseScheduleInput, resolveRange, runDueReportSchedules, schedulePeriod,
  sendTimeHeatmap, totals, workflowReport, type ReportConfig,
} from '../src/reports';
import { REPORT_INDEXES } from '../src/schema';
import { rowsOf, withTenant, type TenantContext } from '../src/tenant';
import { asApp, asOwner, freshDb, pgError } from './helpers';

let env: Awaited<ReturnType<typeof freshDb>>;
const id = () => randomUUID();
const RS = 1;
const group = id(), otherGroup = id();
const A = id(), B = id(), F = id();
const admin = id(), analystA = id(), memberB = id(), gone = id();
const domA = id(), mbA = id(), campA = id(), campOld = id(), domB = id(), mbB = id(), campB = id();
const NOW = new Date();
const DAY = 86_400_000;
const ago = (days: number, hours = 0) => new Date(NOW.getTime() - days * DAY - hours * 3600_000).toISOString();
const range = resolveRange('7d', undefined, undefined, NOW);

// Business A, this period (sent 2 days ago): 10 emails to 10 contacts.
//   contacts 0-3 tagged 'pharmacy' (time zone America/New_York), 4-9 untagged.
//   msg 0: genuine click (x2 events) + reply        msg 1: genuine click
//   msg 2: bot clicks only (3 scanner clicks)       msg 3: uncertain click
//   msg 4: genuine open                             msg 5: hard bounce (not delivered)
//   msg 6: unsubscribe                              msg 7: complaint
//   msg 8: blocked (never sent)                     msg 9: queued (never sent)
// Previous period (10 days ago): 4 emails, 1 genuine click.
// Business B: 3 emails, 3 genuine clicks (must never appear in A's numbers).
const owner = id(), lead0 = id(), lead1 = id(), lead4 = id();
const contactsA: string[] = Array.from({ length: 10 }, id);
const msgsA: string[] = Array.from({ length: 10 }, id);
const prevMsgs: string[] = Array.from({ length: 4 }, id);
const contactsB: string[] = Array.from({ length: 3 }, id);
const msgsB: string[] = Array.from({ length: 3 }, id);

beforeAll(async () => {
  env = await freshDb();
  const q = (s: string, p: unknown[] = []) => env.pg.query(s, p);
  await q(`INSERT INTO groups (id, name) VALUES ($1,'G'), ($2,'Other')`, [group, otherGroup]);
  await q(`INSERT INTO organizations (id, group_id, slug, name, open_tracking_enabled) VALUES
    ($1,$4,'alpha','Alpha',true), ($2,$4,'beta','Beta',false), ($3,$5,'foreign','Foreign',false)`, [A, B, F, group, otherGroup]);
  await q(`INSERT INTO users (id, group_id, email, name, password_hash, group_role) VALUES
    ($1,$5,'admin@x.test','Admin','x','group_admin'), ($2,$5,'ana@x.test','Ana','x',NULL),
    ($3,$5,'bo@x.test','Bo','x',NULL), ($4,$5,'gone@x.test','Gone','x',NULL)`, [admin, analystA, memberB, gone, group]);
  await q(`INSERT INTO memberships (user_id, organization_id, role) VALUES ($1,$3,'analyst'), ($2,$4,'member')`, [analystA, memberB, A, B]);
  await q(`INSERT INTO memberships (user_id, organization_id, role, deactivated_at) VALUES ($1,$2,'analyst', now())`, [gone, A]);
  await q(`INSERT INTO sending_domains (id, organization_id, domain) VALUES ($1,$2,'a.test'), ($3,$4,'b.test')`, [domA, A, domB, B]);
  await q(`INSERT INTO mailboxes (id, organization_id, domain_id, address, display_name, provider) VALUES
    ($1,$2,$3,'x@a.test','X','google'), ($4,$5,$6,'y@b.test','Y','google')`, [mbA, A, domA, mbB, B, domB]);
  await q(`INSERT INTO campaigns (id, organization_id, name, status) VALUES ($1,$2,'Spring','completed'), ($3,$2,'Winter','completed'), ($4,$5,'B camp','completed')`,
    [campA, A, campOld, campB, B]);
  for (const [i, c] of contactsA.entries()) {
    await q(`INSERT INTO contacts (id, organization_id, email, email_normalized, tags, timezone) VALUES ($1,$2,$3,$3,$4,$5)`,
      [c, A, `c${i}@corp.test`, i < 4 ? ['pharmacy'] : [], i < 4 ? 'America/New_York' : null]);
  }
  for (const [i, c] of contactsB.entries()) {
    await q(`INSERT INTO contacts (id, organization_id, email, email_normalized) VALUES ($1,$2,$3,$3)`, [c, B, `b${i}@corp.test`]);
  }
  const msg = (m: string, org: string, camp: string, mb: string, c: string, status: string, created: string, accepted: string | null, bounce: string | null = null) =>
    q(`INSERT INTO messages (id, organization_id, campaign_id, contact_id, mailbox_id, idempotency_key, message_id_header, status, created_at, accepted_at, bounce_type)
       VALUES ($1,$2,$3,$4,$5,$10,$10,$6,$7,$8,$9)`, [m, org, camp, c, mb, status, created, accepted, bounce, `k-${m}`]);
  for (const [i, m] of msgsA.entries()) {
    const status = i === 8 ? 'blocked' : i === 9 ? 'queued' : i === 5 ? 'failed' : 'accepted';
    await msg(m, A, campA, mbA, contactsA[i]!, status, ago(2), status === 'accepted' ? ago(2) : null, i === 5 ? 'hard' : null);
  }
  for (const [i, m] of prevMsgs.entries()) await msg(m, A, campOld, mbA, contactsA[i + 4]!, 'accepted', ago(10), ago(10));
  for (const [i, m] of msgsB.entries()) await msg(m, B, campB, mbB, contactsB[i]!, 'accepted', ago(2), ago(2));

  const ev = async (org: string, m: string, type: 'click' | 'open', cls: string, at: string) => {
    const e = id();
    await q(`INSERT INTO raw_events (id, organization_id, message_id, type, occurred_at) VALUES ($1,$2,$3,$4,$5)`, [e, org, m, type, at]);
    await q(`INSERT INTO event_classifications (event_id, occurred_at, organization_id, message_id, ruleset_version, class, reasons)
             VALUES ($1,$2,$3,$4,$5,$6,'[]')`, [e, at, org, m, RS, cls]);
  };
  // 15:00 UTC on a known day = 10:00 or 11:00 in New York, depending on DST; checked via the local hour below.
  await ev(A, msgsA[0]!, 'click', 'likely_human', ago(1));
  await ev(A, msgsA[0]!, 'click', 'likely_human', ago(1));
  await ev(A, msgsA[1]!, 'click', 'likely_human', ago(1));
  for (let k = 0; k < 3; k++) await ev(A, msgsA[2]!, 'click', 'known_automated', ago(2));
  await ev(A, msgsA[3]!, 'click', 'uncertain', ago(1));
  await ev(A, msgsA[4]!, 'open', 'likely_human', ago(1));
  await ev(A, msgsA[2]!, 'open', 'machine_open', ago(2));
  await ev(A, prevMsgs[0]!, 'click', 'likely_human', ago(9));
  for (const m of msgsB) await ev(B, m, 'click', 'likely_human', ago(1));
  const inbound = (m: string, type: string, at: string) =>
    q(`INSERT INTO inbound_events (organization_id, message_id, type, occurred_at) VALUES ($1,$2,$3,$4)`, [A, m, type, at]);
  await inbound(msgsA[0]!, 'reply', ago(1));
  await inbound(msgsA[0]!, 'auto_reply', ago(1)); // never a reply
  await inbound(msgsA[6]!, 'unsubscribe', ago(1));
  await inbound(msgsA[7]!, 'complaint', ago(1));

  // Leads: contact 0 replied and was won; contact 1 is a new lead; contact 4 is only "warming up".
  await q(`INSERT INTO lead_owners (id, organization_id, name, email) VALUES ($1,$2,'Jo','jo@a.test')`, [owner, A]);
  await q(`INSERT INTO leads (id, organization_id, contact_id, owner_id, status, source, assigned_at, created_at) VALUES
    ($1,$4,$5,$8,'won','outbound',$9,$9), ($2,$4,$6,$8,'new','outbound',$9,$9), ($3,$4,$7,NULL,'engaged','outbound',NULL,$9)`,
    [lead0, lead1, lead4, A, contactsA[0], contactsA[1], contactsA[4], owner, ago(1, 6)]);
  await q(`INSERT INTO lead_activities (organization_id, lead_id, kind, detail, at) VALUES
    ($1,$2,'status','{"from":"new","to":"contacted"}',$3), ($1,$2,'status','{"from":"contacted","to":"won"}',$4)`,
    [A, lead0, ago(1, 2), ago(1, 1)]);
  await asApp(env.pg);
}, 60_000);
afterAll(() => env.pg.close());

const ctx = (orgIds: string[], userId: string | null = null, g: string = group): TenantContext => ({ userId, groupId: g, orgIds });
const inA = <T>(fn: Parameters<typeof withTenant<T>>[2]) => withTenant(env.db, ctx([A], analystA), fn);

describe('report metrics', () => {
  it('counts the cohort of sent emails: blocked and queued excluded, bots never genuine', async () => {
    const t = await inA((tx) => totals(tx, range, {}, RS));
    expect(t.sent).toBe(8);
    expect(t.delivered).toBe(7);
    expect(t.bounces).toBe(1);
    expect(t.hardBounces).toBe(1);
    expect(t.genuineClicks).toBe(2);       // emails with a genuine click: msg 0 and msg 1
    expect(t.genuineClickEvents).toBe(3);  // msg 0 clicked twice
    expect(t.botClicks).toBe(3);           // filtered out
    expect(t.uncertainClicks).toBe(1);     // not counted as genuine
    expect(t.genuineOpens).toBe(1);        // machine (Apple MPP) open excluded
    expect(t.deliveredOpenTracked).toBe(7);
    expect(t.replies).toBe(1);             // auto-reply excluded
    expect(t.unsubscribes).toBe(1);
    expect(t.complaints).toBe(1);
    expect(t.leads).toBe(2);               // won + new; "engaged" is not a lead yet
    expect(t.won).toBe(1);
    expect(metricValue('genuineClickRate', t)).toBeCloseTo(2 / 7);
    expect(metricValue('replyRate', t)).toBeCloseTo(1 / 7);
    expect(metricValue('bounceRate', t)).toBeCloseTo(1 / 8);
  });

  it('a group context with both businesses adds them; a business context never sees the other', async () => {
    const both = await withTenant(env.db, ctx([A, B], admin), (tx) => aggregate(tx, range, 'business', {}, RS));
    expect(both.find((r) => r.key === B)?.genuineClicks).toBe(3);
    expect(both.find((r) => r.key === A)?.genuineClicks).toBe(2);
    // Beta has open tracking off: its deliveries are not in the open-rate denominator.
    expect(both.find((r) => r.key === B)?.deliveredOpenTracked).toBe(0);
    const onlyA = await inA((tx) => aggregate(tx, range, 'business', { orgId: B }, RS));
    expect(onlyA).toHaveLength(0);
  });

  it('previous period and deltas', async () => {
    const prev = await inA((tx) => totals(tx, range.prev, {}, RS));
    expect(prev.sent).toBe(4);
    expect(prev.genuineClicks).toBe(1);
    const cur = await inA((tx) => totals(tx, range, {}, RS));
    expect(fmtDelta('sent', cur.sent, prev.sent)).toBe('+100%');
    // 2/7 = 28.6% vs 1/4 = 25.0% → +3.6 pts
    expect(fmtDelta('genuineClickRate', metricValue('genuineClickRate', cur), metricValue('genuineClickRate', prev))).toBe('+3.6 pts');
    expect(fmtDelta('bounceRate', 0.1, null)).toBe('');
  });

  it('breaks down by tag, tag vs everyone else, time zone and day', async () => {
    const tags = await inA((tx) => aggregate(tx, range, 'tag', {}, RS));
    expect(tags.find((t) => t.key === 'pharmacy')).toMatchObject({ sent: 4, genuineClicks: 2, replies: 1 });
    expect(tags.find((t) => t.key === '(no tag)')).toMatchObject({ sent: 4, genuineClicks: 0 });
    const split = await inA((tx) => aggregate(tx, range, { tagSplit: 'pharmacy' }, {}, RS));
    expect(split.find((t) => t.key === 'tagged')?.label).toContain('pharmacy');
    expect(split.find((t) => t.key === 'others')?.sent).toBe(4);
    const tz = await inA((tx) => aggregate(tx, range, 'timezone', {}, RS));
    expect(tz.find((t) => t.key === 'America/New_York')?.sent).toBe(4);
    expect(tz.find((t) => t.key === 'Europe/London')?.sent).toBe(4); // business default
    const filtered = await inA((tx) => totals(tx, range, { tag: 'pharmacy' }, RS));
    expect(filtered.sent).toBe(4);
    const days = await inA((tx) => aggregate(tx, range, 'day', {}, RS));
    expect(days).toHaveLength(1);
    expect(bucketKeys(range, 'day')).toContain(days[0]!.key);
  });

  it('funnel: delivered → genuine click → reply → lead → qualified → won', async () => {
    const f = await inA((tx) => funnel(tx, range, {}, RS));
    expect(f).toMatchObject({ delivered: 7, clicked: 2, replied: 1, lead: 2, qualified: 1, won: 1 });
  });

  it('best send time uses the recipient local time and genuine engagement only', async () => {
    const cells = await inA((tx) => sendTimeHeatmap(tx, range, {}, RS));
    const clicks = cells.reduce((s, c) => s + c.clicks, 0);
    const replies = cells.reduce((s, c) => s + c.replies, 0);
    expect(clicks).toBe(3); // bot and uncertain clicks excluded
    expect(replies).toBe(1);
    const at = new Date(ago(1));
    const nyHour = Number(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', hourCycle: 'h23' }).format(at));
    expect(cells.some((c) => c.hour === nyHour && c.clicks >= 1)).toBe(true);
  });

  it('leads report and owner leaderboard', async () => {
    const r = await inA((tx) => leadsReport(tx, range, {}));
    expect(r.created).toBe(2);
    expect(r.won).toBe(1);
    expect(r.medianResponseHours).toBeCloseTo(4, 0);
    const jo = r.owners.find((o) => o.id === owner)!;
    expect(jo).toMatchObject({ assigned: 2, contacted: 1, won: 1, open: 1 });
    expect(r.byStatus.find((s) => s.status === 'engaged')?.n).toBe(1);
  });

  it('workflow report lists timed rules even before they send', async () => {
    const w = await inA((tx) => workflowReport(tx, range, {}, RS));
    expect(w.some((x) => x.key === 'no_engagement_followup')).toBe(true);
    expect(w.every((x) => x.orgId === A)).toBe(true);
  });
});

describe('saved reports: row level security', () => {
  const cfg: ReportConfig = { ...DEFAULT_REPORT, filters: {} };
  let repA = '', repB = '', repGroup = '';

  beforeAll(async () => {
    repA = await withTenant(env.db, ctx([A], analystA), (tx) => createSavedReport(tx, { groupId: group, orgId: A, name: 'A weekly', description: null, config: cfg, userId: analystA }));
    repB = await withTenant(env.db, ctx([B], memberB), (tx) => createSavedReport(tx, { groupId: group, orgId: B, name: 'B weekly', description: null, config: cfg, userId: memberB }));
    repGroup = await withTenant(env.db, ctx([A, B], admin), (tx) => createSavedReport(tx, { groupId: group, orgId: null, name: 'Group', description: null, config: cfg, userId: admin }));
  });

  it('a business sees only its own saved reports', async () => {
    const a = await withTenant(env.db, ctx([A], analystA), (tx) => listSavedReports(tx, A));
    expect(a.map((r) => r.id)).toEqual([repA]);
    const peek = await withTenant(env.db, ctx([A], analystA), (tx) => tx.execute(sql`SELECT id FROM saved_reports WHERE id = ${repB}`));
    expect(rowsOf(peek)).toHaveLength(0);
  });

  it('group-level reports are visible to group admins/analysts only', async () => {
    const g = await withTenant(env.db, ctx([A, B], admin), (tx) => listSavedReports(tx, null));
    expect(g.map((r) => r.id)).toEqual([repGroup]);
    // A business user with the same group id still cannot see them.
    const none = await withTenant(env.db, ctx([A], analystA), (tx) => listSavedReports(tx, null));
    expect(none).toHaveLength(0);
    // Nor can a system job (no user).
    const sys = await withTenant(env.db, ctx([A, B], null), (tx) => listSavedReports(tx, null));
    expect(sys).toHaveLength(0);
  });

  it('cannot create a report in another business, another group, or at group level without a group role', async () => {
    expect(await pgError(withTenant(env.db, ctx([A], analystA), (tx) =>
      createSavedReport(tx, { groupId: group, orgId: B, name: 'x', description: null, config: cfg, userId: analystA })))).toMatch(/row-level security/i);
    expect(await pgError(withTenant(env.db, ctx([A], analystA), (tx) =>
      createSavedReport(tx, { groupId: group, orgId: null, name: 'x', description: null, config: cfg, userId: analystA })))).toMatch(/row-level security/i);
    expect(await pgError(withTenant(env.db, ctx([A], analystA), (tx) =>
      createSavedReport(tx, { groupId: otherGroup, orgId: A, name: 'x', description: null, config: cfg, userId: analystA })))).toMatch(/row-level security/i);
  });

  it('cannot edit or delete another business report (no rows match)', async () => {
    const n = await withTenant(env.db, ctx([A], analystA), (tx) => tx.execute(sql`UPDATE saved_reports SET name = 'hacked' WHERE id = ${repB} RETURNING id`));
    expect(rowsOf(n)).toHaveLength(0);
    const d = await withTenant(env.db, ctx([A], analystA), (tx) => tx.execute(sql`DELETE FROM saved_reports WHERE id = ${repB} RETURNING id`));
    expect(rowsOf(d)).toHaveLength(0);
  });

  it('a schedule cannot point at a report of another business (composite foreign key)', async () => {
    const err = await pgError(withTenant(env.db, ctx([A, B], admin), (tx) => tx.execute(sql`
      INSERT INTO report_schedules (organization_id, report_id, frequency, recipients, next_run_at)
      VALUES (${A}, ${repB}, 'weekly', ${`{${admin}}`}::uuid[], now())`)));
    expect(err).toMatch(/foreign key/i);
    const grp = await pgError(withTenant(env.db, ctx([A, B], admin), (tx) => tx.execute(sql`
      INSERT INTO report_schedules (organization_id, report_id, frequency, recipients, next_run_at)
      VALUES (${A}, ${repGroup}, 'weekly', ${`{${admin}}`}::uuid[], now())`)));
    expect(grp).toMatch(/foreign key/i);
  });
});

describe('scheduled report emails', () => {
  let reportId = '';
  let scheduleId = '';

  beforeAll(async () => {
    const config: ReportConfig = { ...DEFAULT_REPORT, dimension: 'campaign', metrics: ['sent', 'genuineClickRate', 'replyRate'] };
    reportId = await withTenant(env.db, ctx([A], analystA), (tx) =>
      createSavedReport(tx, { groupId: group, orgId: A, name: 'Weekly digest', description: null, config, userId: analystA }));
    const input = parseScheduleInput({ frequency: 'weekly', weekday: 1, hour: 8, timezone: 'Europe/London', recipients: [analystA, admin, memberB, gone] })!;
    scheduleId = await withTenant(env.db, ctx([A], analystA), (tx) => createSchedule(tx, { ...input, orgId: A, reportId, userId: analystA }, new Date(NOW.getTime() - 8 * DAY)));
  });

  const run = (now = NOW) => withTenant(env.db, { userId: null, groupId: null, orgIds: [A] }, (tx) =>
    runDueReportSchedules(tx, A, now, { appOrigin: 'http://localhost:3000', rs: RS }));
  const notifs = () => withTenant(env.db, ctx([A]), async (tx) => rowsOf<{ to_email: string; subject: string; text_body: string; kind: string }>(
    await tx.execute(sql`SELECT to_email, subject, text_body, kind FROM notifications WHERE kind = 'scheduled_report' ORDER BY to_email`)));

  it('queues one summary per recipient who can still open the business', async () => {
    const r = await run();
    expect(r).toMatchObject({ schedules: 1, queued: 2 });
    const n = await notifs();
    // Bo is only a member of Beta; Gone's membership is deactivated.
    expect(n.map((x) => x.to_email)).toEqual(['admin@x.test', 'ana@x.test']);
    expect(n[0]!.subject).toContain('[Alpha] Weekly digest');
    expect(n[0]!.text_body).toContain('Genuine click rate');
    expect(n[0]!.text_body).toContain('bot clicks');
    expect(n[0]!.text_body).toContain('/b/alpha/reports/saved/');
  });

  it('is idempotent: a second run, or a replay of the same slot, queues nothing new', async () => {
    expect(await run()).toMatchObject({ schedules: 0, queued: 0 });
    // Simulate a crash after queueing but before moving next_run_at: the same slot runs again.
    const [s] = await withTenant(env.db, ctx([A]), async (tx) => rowsOf<{ last: string }>(await tx.execute(sql`
      SELECT next_run_at::text AS last FROM report_schedules WHERE id = ${scheduleId}`)));
    expect(new Date(s!.last).getTime()).toBeGreaterThan(NOW.getTime());
    await asOwner(env.pg);
    const first = await env.pg.query<{ k: string }>(`SELECT dedupe_key AS k FROM notifications WHERE kind = 'scheduled_report' LIMIT 1`);
    const slot = first.rows[0]!.k.split(':').slice(2, -1).join(':');
    await env.pg.query(`UPDATE report_schedules SET next_run_at = $1 WHERE id = $2`, [slot, scheduleId]);
    await asApp(env.pg);
    expect(await run()).toMatchObject({ schedules: 1, queued: 0, skipped: 2 });
    expect(await notifs()).toHaveLength(2);
  });

  it('next slot and reporting period', () => {
    // Monday 08:00 London, from a Wednesday in winter (UTC+0) and in summer (UTC+1).
    expect(nextRunAt({ frequency: 'weekly', weekday: 1, monthDay: 1, hour: 8, timezone: 'Europe/London' }, new Date('2026-01-07T12:00:00Z')).toISOString())
      .toBe('2026-01-12T08:00:00.000Z');
    expect(nextRunAt({ frequency: 'weekly', weekday: 1, monthDay: 1, hour: 8, timezone: 'Europe/London' }, new Date('2026-07-08T12:00:00Z')).toISOString())
      .toBe('2026-07-13T07:00:00.000Z');
    // Exactly at the slot: the next one, a week later.
    expect(nextRunAt({ frequency: 'weekly', weekday: 1, monthDay: 1, hour: 8, timezone: 'UTC' }, new Date('2026-01-12T08:00:00Z')).toISOString())
      .toBe('2026-01-19T08:00:00.000Z');
    expect(nextRunAt({ frequency: 'monthly', weekday: 1, monthDay: 3, hour: 9, timezone: 'America/New_York' }, new Date('2026-01-20T00:00:00Z')).toISOString())
      .toBe('2026-02-03T14:00:00.000Z');
    expect(schedulePeriod({ frequency: 'weekly', timezone: 'UTC' }, new Date('2026-01-12T08:00:00Z'))).toEqual({ from: '2026-01-05', to: '2026-01-11' });
    expect(schedulePeriod({ frequency: 'monthly', timezone: 'UTC' }, new Date('2026-03-01T08:00:00Z'))).toEqual({ from: '2026-02-01', to: '2026-02-28' });
  });

  it('rejects invalid schedules', () => {
    expect(parseScheduleInput({ frequency: 'daily', recipients: [admin] })).toBeNull();
    expect(parseScheduleInput({ frequency: 'weekly', recipients: [] })).toBeNull();
    expect(parseScheduleInput({ frequency: 'weekly', timezone: 'Mars/Base', recipients: [admin] })).toBeNull();
    expect(parseScheduleInput({ frequency: 'weekly', hour: 24, recipients: [admin] })).toBeNull();
  });
});

describe('report definitions and indexes', () => {
  it('validates saved-report definitions and drops unknown keys', () => {
    expect(parseReportConfig({ ...DEFAULT_REPORT, evil: 'DROP TABLE' })).toEqual(DEFAULT_REPORT);
    expect(parseReportConfig({ ...DEFAULT_REPORT, metrics: ['sent; DROP'] })).toBeNull();
    expect(parseReportConfig({ ...DEFAULT_REPORT, dimension: 'm.id' })).toBeNull();
    expect(parseReportConfig({ ...DEFAULT_REPORT, filters: { campaignId: "x' OR 1=1" } })).toBeNull();
    expect(parseReportConfig({ ...DEFAULT_REPORT, filters: { tag: 'pharmacy' } })?.filters.tag).toBe('pharmacy');
    expect(parseReportConfig({ ...DEFAULT_REPORT, range: { preset: 'custom', from: '2026-02-31', to: '2026-03-01' } })).toBeNull();
  });

  it('resolves ranges and the previous period of the same length', () => {
    const r = resolveRange('custom', '2026-03-10', '2026-03-01', new Date('2026-04-01T10:00:00Z'));
    expect(r).toMatchObject({ from: '2026-03-01', to: '2026-03-10', days: 10, prev: { from: '2026-02-19', to: '2026-02-28' } });
    expect(resolveRange('bogus', undefined, undefined, new Date('2026-04-01T10:00:00Z'))).toMatchObject({ preset: '30d', from: '2026-03-03', to: '2026-04-01' });
    expect(resolveRange('mtd', undefined, undefined, new Date('2026-04-01T10:00:00Z')).days).toBe(1);
    expect(resolveRange('custom', '2026-01-01', '2027-06-01', new Date('2026-04-01T10:00:00Z')).to).toBe('2026-04-01');
  });

  it('creates every index listed in schema.ts, and lists every index the migration creates', async () => {
    await asOwner(env.pg);
    const { rows } = await env.pg.query<{ tablename: string; indexname: string }>(`SELECT tablename, indexname FROM pg_indexes WHERE schemaname = 'public'`);
    await asApp(env.pg);
    const have = new Set(rows.map((r) => `${r.tablename}.${r.indexname}`));
    for (const i of REPORT_INDEXES) expect(have, i.name).toContain(`${i.table}.${i.name}`);
    const { readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const { MIGRATIONS_DIR } = await import('../src/migrate');
    const text = readFileSync(join(MIGRATIONS_DIR, '0011_reports.sql'), 'utf8');
    const names = [...text.matchAll(/INDEX IF NOT EXISTS (\w+)/g)].map((m) => m[1]);
    expect(names.sort()).toEqual(REPORT_INDEXES.map((i) => i.name).sort());
  });
});
