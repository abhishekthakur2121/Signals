import { createServer } from 'node:http';
import { isIP } from 'node:net';
import { createDb } from '@signal/db';
import { loadAsn } from './asn';
import { handle } from './handler';

const { DATABASE_URL, TRACKING_SECRET, ASN_MMDB_PATH, TRUST_PROXY, APP_ORIGIN } = process.env;
if (!DATABASE_URL) throw new Error('DATABASE_URL is required');
if (!TRACKING_SECRET) throw new Error('TRACKING_SECRET is required');
const port = Number(process.env.TRACK_PORT ?? 3100);

const { db } = createDb(DATABASE_URL, { max: 10 });
const asn = await loadAsn(ASN_MMDB_PATH);

function clientIp(req: import('node:http').IncomingMessage): string | null {
  if (TRUST_PROXY === '1') {
    const xff = String(req.headers['x-forwarded-for'] ?? '').split(',').map((s) => s.trim()).filter(Boolean).at(-1);
    if (xff && isIP(xff)) return xff;
  }
  const ip = req.socket.remoteAddress?.replace(/^::ffff:/, '') ?? null;
  return ip && isIP(ip) ? ip : null;
}

const server = createServer(async (req, res) => {
  try {
    // Bodies are tiny (browser-check report, one-click unsubscribe marker); website forms get 32 KB.
    const cap = (req.url ?? '').startsWith('/f/') ? 32_768 : 4096;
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
  } catch (err) {
    console.error('[track] error', err instanceof Error ? err.message : err);
    if (!res.headersSent) res.writeHead(503, { 'Content-Type': 'text/plain', 'Retry-After': '5' }).end('Temporarily unavailable');
  }
});
server.headersTimeout = 10_000;
server.requestTimeout = 15_000;
server.listen(port, () => console.log(`[track] listening on :${port}`));
