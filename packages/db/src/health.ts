import { connect as netConnect, type Socket } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import { sql } from 'drizzle-orm';
import type { Db } from './tenant';

/**
 * Liveness and readiness checks shared by web, track and worker.
 *
 *   /healthz  liveness: the process is up and serving. No dependencies are checked.
 *   /readyz   readiness: the database answers `select 1`; Redis answers PING if REDIS_URL is set.
 *
 * Responses say only "ok" / "fail" per check: no hostnames, error messages or versions.
 */

export type CheckState = 'ok' | 'fail' | 'not_configured';
export interface Readiness {
  status: 'ok' | 'fail';
  checks: Record<string, CheckState>;
  [extra: string]: unknown;
}

const withTimeout = <T>(p: Promise<T>, ms: number): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms);
    p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });

/** `select 1` against the database. Resolves ok / fail, never throws. */
export async function checkDb(db: Db, timeoutMs = 3000): Promise<CheckState> {
  try {
    await withTimeout(db.execute(sql`select 1`), timeoutMs);
    return 'ok';
  } catch {
    return 'fail';
  }
}

/**
 * Redis PING over a raw socket (redis:// or rediss://, optional user:password), so the web app
 * and tracking service can report Redis without depending on a Redis client.
 */
export async function pingRedis(url: string | undefined, timeoutMs = 2000): Promise<CheckState> {
  if (!url) return 'not_configured';
  let u: URL;
  try { u = new URL(url); } catch { return 'fail'; }
  if (u.protocol !== 'redis:' && u.protocol !== 'rediss:') return 'fail';
  const port = Number(u.port || 6379);
  const host = u.hostname || '127.0.0.1';
  const user = decodeURIComponent(u.username);
  const pass = decodeURIComponent(u.password);
  const cmd = (...args: string[]) => `*${args.length}\r\n${args.map((a) => `$${Buffer.byteLength(a)}\r\n${a}\r\n`).join('')}`;
  const payload = (pass ? (user ? cmd('AUTH', user, pass) : cmd('AUTH', pass)) : '') + cmd('PING');
  const expected = pass ? 2 : 1;

  return new Promise<CheckState>((resolve) => {
    let done = false;
    let sock: Socket;
    const finish = (s: CheckState) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      sock?.destroy();
      resolve(s);
    };
    const timer = setTimeout(() => finish('fail'), timeoutMs);
    let buf = '';
    const onConnect = () => sock.write(payload);
    sock = u.protocol === 'rediss:'
      ? tlsConnect({ host, port, servername: host }, onConnect)
      : netConnect({ host, port }, onConnect);
    sock.setEncoding('utf8');
    sock.on('data', (d: string) => {
      buf += d;
      const lines = buf.split('\r\n').filter(Boolean);
      if (lines.some((l) => l.startsWith('-'))) return finish('fail');
      if (lines.length >= expected) finish(lines[expected - 1] === '+PONG' ? 'ok' : 'fail');
    });
    sock.on('error', () => finish('fail'));
    sock.on('close', () => finish('fail'));
  });
}

/** Builds the readiness body: ok only when every configured check is ok. */
export function readiness(checks: Record<string, CheckState>, extra: Record<string, unknown> = {}): Readiness {
  const status = Object.values(checks).every((c) => c !== 'fail') ? 'ok' : 'fail';
  return { status, checks, ...extra };
}
