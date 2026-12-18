// Load test against a running local stack (`npm run stack`). No extra dependencies.
//
//   npm run loadtest                                  100k contacts, 4 mailboxes, 60 s of dispatch, 20k tracking hits
//   npm run loadtest -- --contacts=2000 --dispatch-seconds=20 --track-requests=2000 --concurrency=20
//
// Every option can also be set as an environment variable: LOADTEST_CONTACTS, LOADTEST_MAILBOXES,
// LOADTEST_DISPATCH_SECONDS, LOADTEST_TRACK_REQUESTS, LOADTEST_CONCURRENCY, LOADTEST_ORG, LOADTEST_KEEP=1,
// LOADTEST_DB_URL (owner connection; default: the stack's database), TRACK_ORIGIN, TRACKING_SECRET.
//
// What it does:
//   1. seeds N contacts into one business (tagged loadtest-<run>), at addresses under loadtest.invalid
//      (a reserved domain that can never receive mail);
//   2. creates one sending mailbox + campaign per --mailboxes and starts them (capture-mode test campaigns);
//   3. measures how fast the running worker dispatches them, for --dispatch-seconds;
//   4. hammers the tracking service's open and click endpoints with --concurrency parallel requests and
//      reports p50/p95/p99 latency and requests per second;
//   5. cancels the test campaigns (unsent messages are dropped) unless --keep.
//
// Safety: it refuses to run if it sees any message sent over SMTP, and its recipients are unroutable.
// Data it creates stays in the database; to reset, stop the stack and delete .signal-local/pgdata.
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { signToken } from '@signal/engagement';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { startCampaign } from '../campaigns';
import { acceptDates } from '../client';
import * as schema from '../schema';
import type { Db } from '../tenant';

const root = resolve(process.cwd(), '..', '..');
const home = join(root, '.signal-local');

function readEnvFile(path: string): Record<string, string> {
  if (!existsSync(path)) return {};
  const out: Record<string, string> = {};
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const m = /^\s*([A-Z][A-Z0-9_]*)\s*=\s*(.*)\s*$/.exec(line);
    if (m) out[m[1]!] = m[2]!.replace(/^(["'])(.*)\1$/, '$2');
  }
  return out;
}
const cfg = { ...readEnvFile(join(root, 'apps', 'web', '.env.local')), ...process.env } as Record<string, string | undefined>;
const args = Object.fromEntries(process.argv.slice(2).map((a) => /^--([a-z-]+)(?:=(.*))?$/.exec(a)).filter(Boolean).map((m) => [m![1]!, m![2] ?? '1']));
const opt = (name: string, envName: string, def: number) => {
  const v = Number(args[name] ?? cfg[envName] ?? def);
  if (!Number.isFinite(v) || v < 0) throw new Error(`--${name} must be a number`);
  return Math.floor(v);
};

const CONTACTS = opt('contacts', 'LOADTEST_CONTACTS', 100_000);
const MAILBOXES = Math.max(1, Math.min(opt('mailboxes', 'LOADTEST_MAILBOXES', 4), 50));
const DISPATCH_SECONDS = opt('dispatch-seconds', 'LOADTEST_DISPATCH_SECONDS', 60);
const TRACK_REQUESTS = opt('track-requests', 'LOADTEST_TRACK_REQUESTS', 20_000);
const CONCURRENCY = Math.max(1, opt('concurrency', 'LOADTEST_CONCURRENCY', 50));
const KEEP = (args.keep ?? cfg.LOADTEST_KEEP) === '1';
const ORG = args.org ?? cfg.LOADTEST_ORG;
const TRACK = (cfg.TRACK_ORIGIN || 'http://localhost:3100').replace(/\/$/, '');

const secretFile = join(home, 'tracking-secret');
const SECRET = cfg.TRACKING_SECRET && cfg.TRACKING_SECRET.length >= 40 ? cfg.TRACKING_SECRET
  : existsSync(secretFile) ? readFileSync(secretFile, 'utf8').trim() : '';
const ownerFile = join(home, 'owner-password');
const DB_URL = cfg.LOADTEST_DB_URL
  ?? (existsSync(ownerFile) ? `postgres://postgres:${encodeURIComponent(readFileSync(ownerFile, 'utf8').trim())}@127.0.0.1:${cfg.STACK_PG_PORT ?? 5433}/postgres` : '');
if (!DB_URL) throw new Error('No database: start `npm run stack` first, or set LOADTEST_DB_URL to an owner connection URL.');
if (!SECRET) throw new Error('No TRACKING_SECRET found (apps/web/.env.local or .signal-local/tracking-secret).');

const run = randomBytes(3).toString('hex');
const tag = `loadtest-${run}`;
const client = postgres(DB_URL, { max: 4, onnotice: () => {} });
const db = drizzle(client, { schema }) as unknown as Db;
acceptDates(client);
const sec = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
const n = (v: number) => Math.round(v).toLocaleString('en-GB');
const log = (s: string) => console.log(`[loadtest] ${s}`);

async function main() {
  const [org] = await client<{ id: string; slug: string; name: string }[]>`
    SELECT id, slug, name FROM organizations WHERE ${ORG ? client`slug = ${ORG}` : client`TRUE`} ORDER BY name LIMIT 1`;
  if (!org) throw new Error(ORG ? `No business with slug ${ORG}` : 'No business found: has the stack loaded its demo data?');
  const [smtp] = await client<{ n: number }[]>`SELECT count(*)::int AS n FROM messages WHERE sent_via = 'smtp'`;
  if (smtp!.n > 0) throw new Error('This database has messages sent over SMTP. The load test only runs against a capture-mode (test) stack.');
  log(`run ${run} · business ${org.name} · ${n(CONTACTS)} contacts · ${MAILBOXES} mailboxes · track ${TRACK}`);

  // ── 1. contacts ─────────────────────────────────────────────────────────────
  let t0 = performance.now();
  for (let from = 0; from < CONTACTS; from += 10_000) {
    const to = Math.min(from + 10_000, CONTACTS) - 1;
    await client`
      INSERT INTO contacts (organization_id, email, email_normalized, first_name, company, recipient_type, lawful_basis, source, collected_at, tags)
      SELECT ${org.id}, e, e, 'Load' || i, 'Loadtest Ltd', 'corporate', 'legitimate_interests', 'load test', now(),
             ARRAY[${tag}::text, ${tag} || '-' || (i % ${MAILBOXES})]
      FROM generate_series(${from}::int, ${to}::int) AS i, LATERAL (SELECT 'lt-' || ${run} || '-' || i || '@loadtest.invalid' AS e) x
      ON CONFLICT (organization_id, email_normalized) DO NOTHING`;
  }
  const seedMs = performance.now() - t0;
  log(`seeded ${n(CONTACTS)} contacts in ${sec(seedMs)} (${n(CONTACTS / (seedMs / 1000))}/s)`);

  // ── 2. mailboxes + campaigns ───────────────────────────────────────────────
  const [dom] = await client<{ id: string }[]>`
    INSERT INTO sending_domains (organization_id, domain, spf_status, dkim_status, dmarc_status)
    VALUES (${org.id}, ${`${run}.loadtest.invalid`}, 'pass', 'pass', 'pass') RETURNING id`;
  const [tpl] = await client<{ id: string }[]>`
    INSERT INTO templates (organization_id, name, subject, format, text_body)
    VALUES (${org.id}, ${`Load test ${run}`}, 'Load test {{first_name}}', 'text', 'Hello {{first_name}}\n\nhttps://example.com/loadtest\n') RETURNING id`;
  const campaigns: string[] = [];
  t0 = performance.now();
  let queued = 0;
  for (let k = 0; k < MAILBOXES; k++) {
    const [mb] = await client<{ id: string }[]>`
      INSERT INTO mailboxes (organization_id, domain_id, address, display_name, provider, daily_limit)
      VALUES (${org.id}, ${dom!.id}, ${`sender${k}@${run}.loadtest.invalid`}, ${`Load test ${k}`}, 'smtp', 5000) RETURNING id`;
    const [cp] = await client<{ id: string }[]>`
      INSERT INTO campaigns (organization_id, name, status, domain_id, mailbox_id, template_id)
      VALUES (${org.id}, ${`Load test ${run} #${k}`}, 'draft', ${dom!.id}, ${mb!.id}, ${tpl!.id}) RETURNING id`;
    campaigns.push(cp!.id);
  }
  // One transaction: every queued email gets the same created_at, so the dispatcher's claim order
  // (created_at, id) interleaves the mailboxes and they can send in parallel.
  await db.transaction(async (tx) => {
    for (const [k, id] of campaigns.entries()) {
      const r = await startCampaign(tx, { orgId: org.id, campaignId: id, tag: `${tag}-${k}`, trackOrigin: TRACK });
      if ('error' in r) throw new Error(r.error);
      queued += r.queued;
    }
  });
  const queueMs = performance.now() - t0;
  // Fresh planner statistics after a bulk load, as autovacuum would produce a little later; without
  // them the first minute of dispatch runs on plans made for empty tables and is not representative.
  await client`ANALYZE contacts, messages, campaigns, mailboxes`;
  log(`started ${MAILBOXES} campaigns, queued ${n(queued)} emails in ${sec(queueMs)} (each mailbox may send 5,000 a day)`);

  // ── 3. dispatch rate ───────────────────────────────────────────────────────
  const sent = async () => (await client<{ n: number; smtp: number }[]>`
    SELECT count(*) FILTER (WHERE status = 'accepted')::int AS n, count(*) FILTER (WHERE sent_via = 'smtp')::int AS smtp
    FROM messages WHERE campaign_id = ANY (${campaigns}::uuid[])`)[0]!;
  let dispatch = { sent: 0, perSec: 0, seconds: 0 };
  if (DISPATCH_SECONDS > 0) {
    log(`measuring dispatch for ${DISPATCH_SECONDS} s (the worker must be running)…`);
    const start = performance.now();
    let first: { at: number; n: number } | null = null;
    let last = { at: start, n: 0 };
    while (performance.now() - start < DISPATCH_SECONDS * 1000) {
      await new Promise((r) => setTimeout(r, 2000));
      const s = await sent();
      if (s.smtp > 0) { await cancel(campaigns); throw new Error('A load-test message went out over SMTP: stopped and cancelled. Run the load test only with EMAIL_MODE=capture.'); }
      const now = performance.now();
      if (!first && s.n > 0) first = { at: last.at, n: last.n };
      if (s.n !== last.n) log(`  ${sec(now - start)}: ${n(s.n)} sent (${n((s.n - last.n) / ((now - last.at) / 1000))}/s)`);
      last = { at: now, n: s.n };
      if (s.n >= queued) break;
    }
    if (!first) log('  nothing was sent: is the worker running against this database (npm run stack)?');
    const span = first ? (last.at - first.at) / 1000 : 0;
    dispatch = { sent: last.n, perSec: span > 0 ? (last.n - first!.n) / span : 0, seconds: span };
    log(`dispatch: ${n(dispatch.sent)} sent, ${dispatch.perSec.toFixed(1)} emails/s (steady state over ${dispatch.seconds.toFixed(0)} s)`);
  }

  // ── 4. tracking endpoints ──────────────────────────────────────────────────
  let track: Record<string, unknown> | null = null;
  if (TRACK_REQUESTS > 0) {
    const msgs = await client<{ id: string; campaign_id: string; link_id: string }[]>`
      SELECT m.id, m.campaign_id, l.id AS link_id FROM messages m
      JOIN links l ON l.organization_id = m.organization_id AND l.campaign_id = m.campaign_id AND NOT l.is_honeypot
      WHERE m.campaign_id = ANY (${campaigns}::uuid[]) AND m.status IN ('accepted', 'queued')
      ORDER BY (m.status = 'accepted') DESC LIMIT 2000`;
    if (msgs.length === 0) throw new Error('No messages to track against.');
    const urls = msgs.flatMap((m) => [
      `${TRACK}/o/${signToken({ o: org.id, m: m.id, k: 'o' }, SECRET)}.gif`,
      `${TRACK}/c/${signToken({ o: org.id, m: m.id, l: m.link_id, k: 'c' }, SECRET)}`,
    ]);
    log(`tracking: ${n(TRACK_REQUESTS)} requests (opens and clicks) with ${CONCURRENCY} in parallel…`);
    track = await hammer(urls, TRACK_REQUESTS, CONCURRENCY);
    log(`tracking: ${JSON.stringify(track)}`);
  }

  // ── 5. cleanup ─────────────────────────────────────────────────────────────
  if (!KEEP) {
    await cancel(campaigns);
    log('test campaigns cancelled (unsent emails dropped). Contacts stay, tagged ' + tag + '.');
  }
  console.log(JSON.stringify({
    run, contacts: CONTACTS, mailboxes: MAILBOXES,
    seed: { seconds: +(seedMs / 1000).toFixed(2), perSec: Math.round(CONTACTS / (seedMs / 1000)) },
    queue: { queued, seconds: +(queueMs / 1000).toFixed(2) },
    dispatch: { sent: dispatch.sent, perSec: +dispatch.perSec.toFixed(1) },
    track,
  }, null, 2));
}

async function cancel(ids: string[]) {
  await client`UPDATE campaigns SET status = 'cancelled' WHERE id = ANY (${ids}::uuid[]) AND status IN ('sending', 'paused', 'draft')`;
  await client`UPDATE messages SET status = 'blocked', blocked_reason = 'campaign_cancelled' WHERE campaign_id = ANY (${ids}::uuid[]) AND status = 'queued'`;
}

/** Closed-loop load: `concurrency` workers each issue requests back to back until `total` are done. */
async function hammer(urls: string[], total: number, concurrency: number) {
  const lat: number[] = [];
  const codes: Record<string, number> = {};
  let next = 0;
  const started = performance.now();
  const worker = async () => {
    for (let i = next++; i < total; i = next++) {
      const t = performance.now();
      let code = 'error';
      try {
        const r = await fetch(urls[i % urls.length]!, { redirect: 'manual', headers: { 'User-Agent': 'signal-loadtest/1.0' } });
        await r.arrayBuffer();
        code = String(r.status);
      } catch { /* counted as error */ }
      lat.push(performance.now() - t);
      codes[code] = (codes[code] ?? 0) + 1;
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));
  const secs = (performance.now() - started) / 1000;
  lat.sort((a, b) => a - b);
  const p = (q: number) => +(lat[Math.min(lat.length - 1, Math.floor(q * lat.length))] ?? 0).toFixed(1);
  return { requests: lat.length, seconds: +secs.toFixed(2), reqPerSec: Math.round(lat.length / secs), p50ms: p(0.5), p95ms: p(0.95), p99ms: p(0.99), maxMs: p(1), status: codes };
}

main().then(() => client.end()).catch(async (e) => {
  console.error('[loadtest] failed:', e instanceof Error ? e.message : e);
  await client.end({ timeout: 2 }).catch(() => undefined);
  process.exit(1);
});
