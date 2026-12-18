// One-command local test stack, free and offline:
//   real PostgreSQL 17 (embedded, no install, no Docker) + web app + tracking service + worker.
// Redis is not needed: the worker runs jobs straight from the outbox table.
//
// Settings come from apps/web/.env.local. Email defaults to EMAIL_MODE=capture: nothing leaves this
// computer; every email appears on the app's "Test inbox" page.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { hash } from '@node-rs/argon2';
import { drizzle } from 'drizzle-orm/postgres-js';
import { acceptDates } from '../client';
import EmbeddedPostgres from 'embedded-postgres';
import postgres from 'postgres';
import { migrate } from '../migrate';
import { postgresRunner } from '../runners';
import * as schema from '../schema';
import { seed } from '../seed';
import type { Db } from '../tenant';
import { ARGON2_OPTS } from './argon';

const root = resolve(process.cwd(), '..', '..');
const home = join(root, '.signal-local');
mkdirSync(home, { recursive: true });

function readEnvFile(path: string): Record<string, string> {
  if (!existsSync(path)) return {};
  const out: Record<string, string> = {};
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const m = /^\s*([A-Z][A-Z0-9_]*)\s*=\s*(.*)\s*$/.exec(line);
    if (!m) continue;
    let v = m[2]!;
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    out[m[1]!] = v;
  }
  return out;
}

/** A secret kept in .signal-local/ (git-ignored), generated on first run. */
function localSecret(name: string, bytes = 24): string {
  const f = join(home, name);
  if (existsSync(f)) return readFileSync(f, 'utf8').trim();
  const v = randomBytes(bytes).toString('base64url');
  writeFileSync(f, v, { mode: 0o600 });
  return v;
}

const fileEnv = readEnvFile(join(root, 'apps', 'web', '.env.local'));
const cfg = { ...fileEnv, ...process.env } as Record<string, string | undefined>;
const PORT = Number(cfg.STACK_PG_PORT ?? 5433);
const ownerPassword = localSecret('owner-password');
const appPassword = randomBytes(24).toString('base64url'); // rotated every start
const trackingSecret = cfg.TRACKING_SECRET && cfg.TRACKING_SECRET.length >= 40 ? cfg.TRACKING_SECRET : localSecret('tracking-secret', 32);
// Encrypts two-factor and webhook secrets; must stay the same between runs, so it is kept in .signal-local/.
const mfaKey = cfg.MFA_ENCRYPTION_KEY || localSecret('mfa-encryption-key', 32);

const dataDir = join(home, 'pgdata');
const pg = new EmbeddedPostgres({
  databaseDir: dataDir, user: 'postgres', password: ownerPassword, port: PORT, persistent: true,
  initdbFlags: ['--encoding=UTF8', '--locale=C'],
  onLog: () => {}, onError: (e) => console.error('[postgres]', String(e).trim()),
});
if (!existsSync(join(dataDir, 'PG_VERSION'))) {
  console.log('[stack] creating local PostgreSQL database (first run only)…');
  await pg.initialise();
}
await pg.start();
// If setup fails, stop the database so it does not keep running in the background.
const failStart = async (e: unknown) => { console.error('[stack] could not start:', e); await pg.stop().catch(() => undefined); process.exit(1); };
process.on('unhandledRejection', failStart);
process.on('uncaughtException', failStart);

const ownerUrl = `postgres://postgres:${encodeURIComponent(ownerPassword)}@127.0.0.1:${PORT}/postgres`;
const owner = postgres(ownerUrl, { max: 1, onnotice: () => {} });
const run = postgresRunner(owner);
const applied = await migrate(run, { appPassword });
if (applied.length) console.log(`[stack] applied migrations: ${applied.join(', ')}`);

const [{ n } = { n: 0 }] = await run.query<{ n: number }>('SELECT count(*)::int AS n FROM groups');
if (n === 0) {
  const password = cfg.SEED_PASSWORD || randomBytes(12).toString('base64url');
  console.log('[stack] loading demo data for the six businesses (about a minute)…');
  const db = drizzle(owner, { schema }) as unknown as Db;
  acceptDates(owner);
  const r = await seed(run, db, { passwordHash: await hash(password, ARGON2_OPTS) });
  console.log(`[stack] demo data ready. Sign in as ${r.adminEmail} (group admin) or ${r.businessUserEmail}.`);
  if (!cfg.SEED_PASSWORD) console.log(`[stack] generated password (shown once): ${password}`);
}
await owner.end();

const appUrl = `postgres://signal_app:${encodeURIComponent(appPassword)}@127.0.0.1:${PORT}/postgres`;
const APP_ORIGIN = cfg.APP_ORIGIN && !cfg.APP_ORIGIN.includes('localhost:3000') ? cfg.APP_ORIGIN : 'http://localhost:3000';
const TRACK_ORIGIN = cfg.TRACK_ORIGIN || 'http://localhost:3100';
const shared: Record<string, string> = {
  DATABASE_URL: appUrl, APP_ORIGIN, TRACK_ORIGIN, TRACKING_SECRET: trackingSecret,
  EMAIL_MODE: cfg.EMAIL_MODE === 'smtp' ? 'smtp' : 'capture', PGLITE: '', REDIS_URL: '', SIGNAL_LOCAL_STACK: '1',
  MFA_ENCRYPTION_KEY: mfaKey,
  // Local testing: webhooks may go to http://localhost (for example a request bin on this machine).
  WEBHOOK_ALLOW_PRIVATE: cfg.WEBHOOK_ALLOW_PRIVATE ?? '1',
};
for (const k of ['SMTP_URL', 'EMAIL_ALLOWLIST', 'EMAIL_ALLOW_ALL', 'IMAP_URL', 'NOTIFY_FROM', 'SEND_MIN_GAP_SECONDS', 'ASN_MMDB_PATH', 'TRUST_PROXY',
  'SEND_BATCH', 'SEND_CONCURRENCY', 'DB_POOL_MAX', 'REPORT_CACHE_SECONDS', 'IMPORT_MAX_MB', 'IMPORT_MAX_ROWS', 'API_RATE_LIMIT_PER_MINUTE']) {
  if (cfg[k]) shared[k] = cfg[k]!;
}
for (const [k, v] of Object.entries(cfg)) if (/^SMTP_URL_[A-Z0-9_]+$/.test(k) && v) shared[k] = v;

const buildStamp = join(home, 'web-build-started');

/** True when there is no web build yet, or code changed since the last one started. */
function needsWebBuild(): boolean {
  if (!existsSync(join(root, 'apps', 'web', '.next', 'BUILD_ID')) || !existsSync(buildStamp)) return true;
  const built = Number(readFileSync(buildStamp, 'utf8')) || 0; // when the last good build started
  const newer = (dir: string): boolean => {
    if (!existsSync(dir)) return false;
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
      const p = join(dir, e.name);
      if (e.isDirectory() ? newer(p) : statSync(p).mtimeMs > built) return true;
    }
    return false;
  };
  return ['apps/web/src', 'packages/db/src', 'packages/engagement/src'].some((d) => newer(join(root, d)))
    || ['apps/web/next.config.ts', 'apps/web/package.json'].some((f) => existsSync(join(root, f)) && statSync(join(root, f)).mtimeMs > built);
}

const children: ChildProcess[] = [];
function start(name: string, args: string[]) {
  const child = spawn('npm', args, { cwd: root, env: { ...process.env, ...shared }, shell: process.platform === 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
  const prefix = (buf: Buffer) => buf.toString().split(/\r?\n/).filter(Boolean).forEach((l) => console.log(`[${name}] ${l}`));
  child.stdout?.on('data', prefix);
  child.stderr?.on('data', prefix);
  child.on('exit', (code) => console.log(`[${name}] stopped (${code ?? 'signal'})`));
  children.push(child);
}
// The web app runs as a production build by default: it needs far less memory than `next dev`
// (which compiles every page on first visit). Set STACK_WEB=dev for live reload while editing.
const webDev = cfg.STACK_WEB === 'dev';
if (!webDev && needsWebBuild()) {
  console.log('[stack] building the web app (a few minutes the first time; again only after code changes)…');
  const startedAt = Date.now();
  const b = spawnSync('npm', ['run', 'build', '-w', '@signal/web'], {
    cwd: root, stdio: 'inherit', shell: process.platform === 'win32',
    env: { ...process.env, ...shared, NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --max-old-space-size=2048`.trim() },
  });
  if (b.status !== 0) await failStart(new Error('web build failed (see above). Try STACK_WEB=dev'));
  writeFileSync(buildStamp, String(startedAt));
}
start('web', ['run', webDev ? 'dev' : 'start', '-w', '@signal/web']);
start('track', ['run', 'start', '-w', '@signal/track']);
start('worker', ['run', 'start', '-w', '@signal/worker']);

console.log(`
[stack] ──────────────────────────────────────────────────────────────
[stack]  App:            ${APP_ORIGIN}${webDev ? ' (dev mode)' : ''}
[stack]  Tracking links: ${TRACK_ORIGIN}
[stack]  Email mode:     ${shared.EMAIL_MODE === 'smtp' ? `SMTP (only to: ${shared.EMAIL_ALLOWLIST ?? 'everyone - EMAIL_ALLOW_ALL=1'})` : 'capture - nothing is sent; see "Test inbox" in the app'}
[stack]  Replies:        ${shared.IMAP_URL ? 'read from IMAP' : 'off (set IMAP_URL to read replies)'}
[stack]  Press Ctrl+C to stop everything.
[stack] ──────────────────────────────────────────────────────────────
`);

let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  console.log('[stack] stopping…');
  for (const c of children) {
    if (!c.pid) continue;
    if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(c.pid), '/T', '/F'], { stdio: 'ignore' });
    else c.kill('SIGTERM');
  }
  await pg.stop().catch(() => undefined);
  process.exit(0);
}
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
