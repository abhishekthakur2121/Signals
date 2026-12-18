import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';

/**
 * Outgoing webhooks: signing, retry schedule and target checks. Shared by the web app (when an
 * endpoint is saved) and the worker (before every delivery).
 *
 * Signature header (same idea as Stripe):
 *   X-Signal-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>
 * Receivers recompute the HMAC over the raw body and reject timestamps older than a few minutes.
 */

export const SIGNATURE_HEADER = 'X-Signal-Signature';
export const MAX_WEBHOOK_ATTEMPTS = 8;

export function newWebhookSecret(): string {
  return `whsec_${randomBytes(24).toString('base64url')}`;
}

export function signWebhook(secret: string, body: string, timestampSec: number): string {
  const v1 = createHmac('sha256', secret).update(`${timestampSec}.${body}`).digest('hex');
  return `t=${timestampSec},v1=${v1}`;
}

/** Receiver-side check (also used in tests and docs). */
export function verifyWebhookSignature(
  secret: string, body: string, header: string, nowSec = Math.floor(Date.now() / 1000), toleranceSec = 300,
): boolean {
  const parts = Object.fromEntries(header.split(',').map((p) => {
    const i = p.indexOf('=');
    return [p.slice(0, i).trim(), p.slice(i + 1).trim()];
  }));
  const t = Number(parts.t);
  if (!Number.isInteger(t) || Math.abs(nowSec - t) > toleranceSec || !/^[0-9a-f]{64}$/.test(parts.v1 ?? '')) return false;
  const expected = Buffer.from(createHmac('sha256', secret).update(`${t}.${body}`).digest('hex'));
  const got = Buffer.from(parts.v1!);
  return got.length === expected.length && timingSafeEqual(got, expected);
}

/**
 * Delay before the next attempt, after `attempt` failed attempts (1-based): 30 s, 2 min, 8 min,
 * 32 min, ~2 h, then 6 h. Null once MAX_WEBHOOK_ATTEMPTS have been made (give up).
 */
export function webhookRetryDelayMs(attempt: number): number | null {
  if (attempt >= MAX_WEBHOOK_ATTEMPTS) return null;
  return Math.min(30_000 * 4 ** Math.max(0, attempt - 1), 6 * 3600_000);
}

/** Should this HTTP status be retried? 2xx = delivered; 408/429/5xx retried; other 4xx give up. */
export function webhookOutcome(status: number): 'delivered' | 'retry' | 'give_up' {
  if (status >= 200 && status < 300) return 'delivered';
  if (status === 408 || status === 429 || status >= 500) return 'retry';
  return 'give_up';
}

// ───────────── SSRF protection ─────────────

function ipv4Private(ip: string): boolean {
  const [a, b, c] = ip.split('.').map(Number) as [number, number, number, number];
  return a === 0 || a === 10 || a === 127 || a >= 224                  // this-net, private, loopback, multicast/reserved
    || (a === 100 && b >= 64 && b <= 127)                              // carrier-grade NAT
    || (a === 169 && b === 254)                                        // link-local (cloud metadata)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || (a === 192 && b === 0 && (c === 0 || c === 2))                  // IETF protocol assignments, TEST-NET-1
    || (a === 198 && (b === 18 || b === 19))                           // benchmarking
    || (a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113);
}

/** True for loopback, private, link-local, CGNAT, multicast and other non-public addresses. */
export function isPrivateAddress(ip: string): boolean {
  const kind = isIP(ip);
  if (kind === 4) return ipv4Private(ip);
  if (kind !== 6) return true;
  const v = ip.toLowerCase().replace(/^\[|\]$/g, '');
  const mapped = /^(?:0{0,4}:){0,5}ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(v) ?? /^::(\d+\.\d+\.\d+\.\d+)$/.exec(v);
  if (mapped) return ipv4Private(mapped[1]!);
  if (/^::ffff:[0-9a-f]{1,4}:[0-9a-f]{1,4}$/.test(v)) {
    const [hi, lo] = v.slice(7).split(':').map((h) => parseInt(h, 16)) as [number, number];
    return ipv4Private(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
  }
  return v === '::' || v === '::1'
    || /^f[cd]/.test(v)                 // unique local fc00::/7
    || /^fe[89ab]/.test(v)              // link-local fe80::/10
    || /^ff/.test(v)                    // multicast
    || /^2001:0?db8:/.test(v)           // documentation
    || /^64:ff9b:/.test(v);             // NAT64 (could reach internal IPv4)
}

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

export interface WebhookUrlPolicy {
  /** Development / local stack: allow http://localhost and private addresses. */
  allowPrivate: boolean;
}

/**
 * Static checks on a webhook URL (no DNS). Returns a problem description or null when acceptable.
 * The worker additionally resolves DNS at connect time and refuses private addresses.
 */
export function webhookUrlProblem(raw: string, policy: WebhookUrlPolicy): string | null {
  let u: URL;
  try { u = new URL(raw); } catch { return 'Enter a full URL, for example https://hooks.example.com/signal.'; }
  if (raw.length > 2000) return 'That URL is too long.';
  if (u.username || u.password) return 'Do not put a username or password in the URL. Use the signing secret to authenticate.';
  const host = u.hostname.toLowerCase();
  const local = LOCAL_HOSTS.has(host) || host.endsWith('.localhost');
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local && policy.allowPrivate)) {
    return policy.allowPrivate ? 'Use https:// (http:// is only allowed for localhost in development).' : 'Use an https:// URL.';
  }
  if (!policy.allowPrivate) {
    if (local) return 'Webhooks cannot be sent to this server or to localhost.';
    const literal = host.replace(/^\[|\]$/g, '');
    if (isIP(literal) && isPrivateAddress(literal)) return 'Webhooks cannot be sent to private or internal network addresses.';
    if (/\.(internal|local|lan|home|corp|intranet)$/.test(host) || !host.includes('.')) return 'Use a public host name.';
  }
  return null;
}

/** Development, or explicitly allowed (local stack): private targets and http://localhost permitted. */
export function webhookAllowPrivate(env: Record<string, string | undefined> = process.env): boolean {
  return env.WEBHOOK_ALLOW_PRIVATE === '1' || env.NODE_ENV !== 'production';
}
