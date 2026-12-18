import { createServer } from 'node:http';
import { isIP } from 'node:net';
import { checkDb, createDb, createLogger, pingRedis, readiness, requestIdFrom } from '@signal/db';
import { loadAsn } from './asn';
import { handle } from './handler';

const { DATABASE_URL, TRACKING_SECRET, ASN_MMDB_PATH, TRUST_PROXY, APP_ORIGIN, REDIS_URL } = process.env;
if (!DATABASE_URL) throw new Error('DATABASE_URL is required');
if (!TRACKING_SECRET) throw new Error('TRACKING_SECRET is required');
const port = Number(process.env.TRACK_PORT ?? 3100);
const SHUTDOWN_TIMEOUT_MS = Math.max(1_000, Number(process.env.SHUTDOWN_TIMEOUT_MS ?? 25_000));

const log = createLogger({ name: 'track' });
const { db, close } = createDb(DATABASE_URL) /* pool: DB_POOL_MAX, default 10 */;
const asn = await loadAsn(ASN_MMDB_PATH, log);

let stopping = false;
let active = 0;

function clientIp(req: import('node:http').IncomingMessage): string | null {
  if (TRUST_PROXY === '1') {
    const xff = String(req.headers['x-forwarded-for'] ?? '').split(',').map((s) => s.trim()).filter(Boolean).at(-1);
    if (xff && isIP(xff)) return xff;
  }
  const ip = req.socket.remoteAddress?.replace(/^::ffff:/, '') ?? null;
  return ip && isIP(ip) ? ip : null;
}

/** First path segment only: the rest of a tracking path is a signed token and is never logged. */
const route = (path: string) => `/${path.split('/')[1] ?? ''}`;

const server = createServer(async (req, res) => {
  const requestId = requestIdFrom(req.headers['x-request-id']);
  res.setHeader('X-Request-Id', requestId);
  const started = Date.now();
  const path = (req.url ?? '/').split('?')[0] ?? '/';
  const rlog = log.child({ requestId });
  active++;
  try {
    if (path === '/readyz') {
      const [dbState, redis] = await Promise.all([checkDb(db), pingRedis(REDIS_URL)]);
      const body = readiness({ db: dbState, redis, accepting: stopping ? 'fail' : 'ok' });
      if (body.status !== 'ok') rlog.warn('not ready', { checks: body.checks });
      res.writeHead(body.status === 'ok' ? 200 : 503, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(body));
      return;
    }
    if (stopping) res.setHeader('Connection', 'close');
    // Bodies are tiny (browser-check report, one-click unsubscribe marker); website forms get 32 KB.
    const cap = path.startsWith('/f/') ? 32_768 : 4096;
    let size = 0;
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      size += (chunk as Buffer).length;
      if (size > cap) { res.writeHead(413).end(); return; }
      chunks.push(chunk as Buffer);
    }
    const url = new URL(req.url ?? '/', 'http://track.invalid');
    const r = await handle({
      method: req.method ?? 'GET',
      path: url.pathname,
      ip: clientIp(req),
      body: Buffer.concat(chunks).toString('utf8'),
      headers: Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k, Array.isArray(v) ? v.join(', ') : v])),
    }, { db, secret: TRACKING_SECRET, asn, ...(APP_ORIGIN ? { appOrigin: APP_ORIGIN } : {}) });
    res.writeHead(r.status, r.headers).end(r.body);
    rlog.debug('request', { method: req.method, route: route(url.pathname), status: r.status, ms: Date.now() - started });
  } catch (err) {
    rlog.error('request failed', { method: req.method, route: route(path), err });
    if (!res.headersSent) res.writeHead(503, { 'Content-Type': 'text/plain', 'Retry-After': '5' }).end('Temporarily unavailable');
  } finally {
    active--;
  }
});
server.headersTimeout = 10_000;
server.requestTimeout = 15_000;
server.listen(port, () => log.info('listening', { port }));

/**
 * SIGTERM / SIGINT: stop accepting connections, let in-flight requests finish (at most
 * SHUTDOWN_TIMEOUT_MS, default 25 s), close the database pool, exit 0.
 */
async function shutdown(signal: string) {
  if (stopping) {
    log.warn('second signal: exiting now', { signal });
    process.exit(1);
  }
  stopping = true;
  log.info('shutting down: finishing in-flight requests', { signal, active, timeoutMs: SHUTDOWN_TIMEOUT_MS });
  const closed = new Promise<void>((r) => server.close(() => r()));
  server.closeIdleConnections();
  const finished = await Promise.race([
    closed.then(() => true),
    new Promise<false>((r) => setTimeout(() => r(false), SHUTDOWN_TIMEOUT_MS).unref()),
  ]);
  if (!finished) {
    log.warn('shutdown timeout: closing remaining connections', { active });
    server.closeAllConnections();
  }
  await Promise.race([close(), new Promise((r) => setTimeout(r, 5_000).unref())]);
  log.info('stopped');
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
