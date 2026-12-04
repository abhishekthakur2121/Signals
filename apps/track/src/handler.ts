import { randomBytes, randomUUID } from 'node:crypto';
import { emailHash, rowsOf, withTenant, type Db } from '@signal/db';
import { signToken, verifyToken } from '@signal/engagement';
import { sql } from 'drizzle-orm';
import type { AsnLookup } from './asn';

export interface TrackRequest {
  method: string;
  path: string;
  ip: string | null;
  headers: Record<string, string | undefined>;
  /** Request body (at most a few KB; only used by browser-check reports and one-click unsubscribe). */
  body?: string;
}
export interface TrackResponse {
  status: number;
  headers: Record<string, string>;
  body: string | Buffer;
}
export interface Deps {
  db: Db;
  secret: string;
  asn: AsnLookup;
  now?: () => Date;
}

// 1×1 transparent GIF
const PIXEL = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
const KEPT_HEADERS = ['accept', 'sec-fetch-site', 'sec-fetch-mode', 'sec-fetch-dest', 'sec-fetch-user', 'sec-ch-ua', 'sec-ch-ua-platform', 'via', 'dnt'];
const BASE_HEADERS = {
  'Cache-Control': 'no-store, max-age=0',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-Robots-Tag': 'noindex, nofollow',
};
const notFound = (): TrackResponse => ({ status: 404, headers: { ...BASE_HEADERS, 'Content-Type': 'text/plain' }, body: 'Not found' });
const html = (status: number, body: string): TrackResponse => ({
  status,
  headers: { ...BASE_HEADERS, 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'" },
  body: `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Email preferences</title><body style="font:15px/1.5 system-ui,sans-serif;max-width:480px;margin:15vh auto;padding:0 16px;color:#16171a">${body}</body>`,
});

/**
 * Tracking edge. Records the raw request first (append-only), then responds fast. Classification
 * happens later in the worker, picked up from the outbox row written in the same transaction.
 */
export async function handle(req: TrackRequest, deps: Deps): Promise<TrackResponse> {
  if (req.path === '/healthz') return { status: 200, headers: { 'Content-Type': 'text/plain' }, body: 'ok' };
  const m = /^\/([couv])\/([A-Za-z0-9_\-.]{20,512}?)(?:\.gif)?$/.exec(req.path);
  if (!m) return notFound();
  const claims = verifyToken(m[2]!, deps.secret);
  if (!claims || claims.k !== m[1]) return notFound();
  const ctx = { userId: null, groupId: null, orgIds: [claims.o] };
  const now = deps.now?.() ?? new Date();

  if (claims.k === 'u') return unsubscribe(req, deps, claims.o, claims.m, now);
  if (claims.k === 'v') return browserCheck(req, deps, claims.o, claims.m, claims.e!, now);

  const method = req.method.toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') return { status: 405, headers: { ...BASE_HEADERS, Allow: 'GET, HEAD' }, body: '' };
  const { asn, asnOrg } = deps.asn.lookup(req.ip);
  const headers = Object.fromEntries(KEPT_HEADERS.filter((h) => req.headers[h]).map((h) => [h, req.headers[h]!.slice(0, 300)]));

  // GET clicks get the landing page with the browser check; HEAD (link checkers) gets a plain redirect.
  const checked = claims.k === 'c' && method === 'GET';
  const eventId = randomUUID();
  const result = await withTenant(deps.db, ctx, async (tx) => {
    const [row] = rowsOf<{ url: string | null; open_on: boolean; click_on: boolean }>(await tx.execute(sql`
      SELECT l.url, o.open_tracking_enabled AS open_on, o.click_tracking_enabled AS click_on
      FROM messages msg
      JOIN organizations o ON o.id = msg.organization_id
      LEFT JOIN links l ON l.id = ${claims.l ?? null} AND l.campaign_id = msg.campaign_id
      WHERE msg.id = ${claims.m}`));
    if (!row) return null;
    if (claims.k === 'c' && !safeUrl(row.url)) return null;
    const record = claims.k === 'c' ? row.click_on : row.open_on;
    if (record) {
      const id = eventId;
      await tx.execute(sql`
        INSERT INTO raw_events (id, organization_id, message_id, link_id, type, occurred_at, ip, user_agent, http_method,
                                accept_language, asn, asn_org, headers, browser_check_served)
        VALUES (${id}, ${claims.o}, ${claims.m}, ${claims.l ?? null}, ${claims.k === 'c' ? 'click' : 'open'}, ${now},
                ${req.ip}::inet, ${req.headers['user-agent']?.slice(0, 1000) ?? null}, ${method},
                ${req.headers['accept-language']?.slice(0, 200) ?? null}, ${asn}, ${asnOrg}, ${JSON.stringify(headers)}::jsonb, ${checked})`);
      await tx.execute(sql`
        INSERT INTO outbox (organization_id, topic, payload)
        VALUES (${claims.o}, 'event.classify', ${JSON.stringify({ eventId: id, kind: claims.k === 'c' ? 'click' : 'open' })}::jsonb)`);
    }
    return { ...row, recorded: record };
  });
  if (!result) return notFound();

  if (claims.k === 'c') {
    if (!checked || !result.recorded) return { status: 302, headers: { ...BASE_HEADERS, Location: result.url! }, body: '' };
    const report = `/v/${signToken({ o: claims.o, m: claims.m, e: eventId, k: 'v' }, deps.secret)}`;
    return landingPage(result.url!, report);
  }
  return { status: 200, headers: { ...BASE_HEADERS, 'Content-Type': 'image/gif', 'Content-Length': String(PIXEL.length) }, body: method === 'HEAD' ? '' : PIXEL };
}

const safeUrl = (u: string | null): u is string => {
  if (!u) return false;
  try {
    const p = new URL(u).protocol;
    return p === 'https:' || p === 'http:';
  } catch {
    return false;
  }
};
const escAttr = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const LS = new RegExp(String.fromCharCode(0x2028), 'g');
const PS = new RegExp(String.fromCharCode(0x2029), 'g');
const BS = String.fromCharCode(92); // backslash
/** JSON string literal that is also safe inside an inline <script>. */
const jsString = (s: string) => JSON.stringify(s).replace(/</g, BS + 'u003c').replace(LS, BS + 'u2028').replace(PS, BS + 'u2029');

/**
 * Click landing page. A person's browser runs the script and is redirected at once; link
 * scanners that only fetch URLs never run it. The script reports one thing: whether the browser
 * says it is automated (navigator.webdriver). No cookies, no storage, no device fingerprint.
 * Without JavaScript the meta refresh still takes the person to the destination.
 */
function landingPage(url: string, reportPath: string): TrackResponse {
  const nonce = randomBytes(16).toString('base64');
  let host = 'the link';
  try { host = new URL(url).host; } catch { /* keep default */ }
  const body = '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
    + '<meta name="referrer" content="no-referrer"><meta name="robots" content="noindex,nofollow"><title>Opening link…</title>'
    + `<noscript><meta http-equiv="refresh" content="0;url=${escAttr(url)}"></noscript></head>`
    + '<body style="font:15px/1.5 system-ui,sans-serif;margin:20vh auto;max-width:480px;padding:0 16px;color:#16171a">'
    + `<p>Opening <a href="${escAttr(url)}" rel="noreferrer noopener">${escAttr(host)}</a>…</p>`
    + `<script nonce="${nonce}">(function(){var u=${jsString(url)},r=${jsString(reportPath)},b=JSON.stringify({w:navigator.webdriver===true});`
    + "try{if(!(navigator.sendBeacon&&navigator.sendBeacon(r,b)))fetch(r,{method:'POST',body:b,keepalive:true,credentials:'omit'})}catch(e){}"
    + 'location.replace(u)})();</script></body></html>';
  return {
    status: 200,
    headers: {
      ...BASE_HEADERS,
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; connect-src 'self'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
    },
    body,
  };
}

/** Browser-check report from the landing page. Accepted once per click, only within 10 minutes. */
async function browserCheck(req: TrackRequest, deps: Deps, orgId: string, messageId: string, eventId: string, now: Date): Promise<TrackResponse> {
  if (req.method.toUpperCase() !== 'POST') return { status: 405, headers: { ...BASE_HEADERS, Allow: 'POST' }, body: '' };
  let automated = false;
  try {
    automated = (JSON.parse(req.body ?? '{}') as { w?: unknown }).w === true;
  } catch { /* malformed: no automation flag */ }
  const ok = await withTenant(deps.db, { userId: null, groupId: null, orgIds: [orgId] }, async (tx) => {
    const [ev] = rowsOf<{ id: string }>(await tx.execute(sql`
      SELECT id FROM raw_events
      WHERE id = ${eventId} AND organization_id = ${orgId} AND message_id = ${messageId} AND type = 'click'
        AND browser_check_served
        AND occurred_at > ${now}::timestamptz - interval '10 minutes'
        AND occurred_at <= ${now}::timestamptz + interval '1 minute'`));
    if (!ev) return false;
    await tx.execute(sql`
      INSERT INTO click_checks (event_id, organization_id, automation_flag)
      VALUES (${eventId}, ${orgId}, ${automated}) ON CONFLICT (event_id) DO NOTHING`);
    return true;
  });
  return ok ? { status: 204, headers: BASE_HEADERS, body: '' } : notFound();
}

/**
 * Unsubscribe. GET shows a confirmation button (link scanners must not unsubscribe people);
 * POST (including RFC 8058 one-click from the mail client) applies it immediately.
 * The suppression is enforced by the pre-send check, so no workflow can override it.
 */
async function unsubscribe(req: TrackRequest, deps: Deps, orgId: string, messageId: string, now: Date): Promise<TrackResponse> {
  const method = req.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD') {
    return html(200, `<h1 style="font-size:20px">Unsubscribe</h1><p>Stop receiving these emails from this sender?</p>
      <form method="post"><button type="submit" style="font:inherit;padding:8px 14px;border-radius:6px;border:1px solid #16171a;background:#16171a;color:#fff;cursor:pointer">Unsubscribe</button></form>`);
  }
  if (method !== 'POST') return { status: 405, headers: { ...BASE_HEADERS, Allow: 'GET, POST' }, body: '' };

  const ok = await withTenant(deps.db, { userId: null, groupId: null, orgIds: [orgId] }, async (tx) => {
    const [row] = rowsOf<{ contact_id: string; email: string; group_id: string }>(await tx.execute(sql`
      SELECT c.id AS contact_id, c.email, o.group_id
      FROM messages m JOIN contacts c ON c.id = m.contact_id JOIN organizations o ON o.id = m.organization_id
      WHERE m.id = ${messageId}`));
    if (!row) return false;
    await tx.execute(sql`UPDATE contacts SET status = 'unsubscribed' WHERE id = ${row.contact_id} AND status = 'active'`);
    await tx.execute(sql`
      INSERT INTO suppressions (group_id, organization_id, email_hash, reason)
      VALUES (${row.group_id}, ${orgId}, ${emailHash(row.email)}, 'unsubscribe')
      ON CONFLICT (organization_id, email_hash) WHERE organization_id IS NOT NULL DO NOTHING`);
    await tx.execute(sql`
      INSERT INTO inbound_events (organization_id, message_id, type, provider_event_id, occurred_at)
      VALUES (${orgId}, ${messageId}, 'unsubscribe', ${`unsub:${messageId}`}, ${now})
      ON CONFLICT (organization_id, provider_event_id) WHERE provider_event_id IS NOT NULL DO NOTHING`);
    await tx.execute(sql`
      INSERT INTO outbox (organization_id, topic, payload)
      VALUES (${orgId}, 'contact.unsubscribed', ${JSON.stringify({ contactId: row.contact_id, messageId })}::jsonb)`);
    return true;
  });
  if (!ok) return notFound();
  return html(200, `<h1 style="font-size:20px">You're unsubscribed</h1><p>You won't receive further marketing emails from this sender. It can take a moment for any email already in transit to stop.</p>`);
}
