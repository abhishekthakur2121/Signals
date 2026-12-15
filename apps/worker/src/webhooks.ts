import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import {
  SIGNATURE_HEADER, decryptSecret, isPrivateAddress, rootKeyFromEnv, rowsOf, signWebhook, webhookOutcome, webhookRetryDelayMs,
  webhookUrlProblem, withTenant, type Db, type TenantContext,
} from '@signal/db';
import { sql } from 'drizzle-orm';

/**
 * Outgoing webhook delivery, run by the worker on a timer for each business.
 *
 *   1. Claim due deliveries (SKIP LOCKED), mark them 'sending' and commit before any network call.
 *   2. POST the JSON payload, signed with the endpoint's secret (X-Signal-Signature).
 *   3. 2xx = delivered. 408/429/5xx/network errors are retried with exponential backoff, up to
 *      8 attempts; other 4xx responses give up straight away. Every attempt records its status code.
 *
 * Delivery is at-least-once: a receiver should de-duplicate on the event id (payload.id).
 * SSRF: https only, the host is resolved at connect time and private/internal addresses are refused
 * (unless allowPrivate, for development), and redirects are never followed.
 */

export interface WebhookEnv {
  allowPrivate: boolean;
  timeoutMs?: number;
  /** Encryption root key (tests); defaults to MFA_ENCRYPTION_KEY from the environment. */
  keyRoot?: Buffer;
  batch?: number;
  now?: () => Date;
}

export interface PostResult { status: number | null; error: string | null }

const system = (orgId: string): TenantContext => ({ userId: null, groupId: null, orgIds: [orgId] });

/** DNS lookup that refuses private addresses, so the check applies to the address actually used. */
function guardedLookup(allowPrivate: boolean) {
  return ((hostname: string, options: { all?: boolean; family?: number }, cb: (err: Error | null, address?: string | LookupAddress[], family?: number) => void) => {
    dnsLookup(hostname, { family: options.family ?? 0, all: true }, (err, addresses) => {
      if (err) return cb(err);
      const list = addresses as LookupAddress[];
      const bad = allowPrivate ? undefined : list.find((a) => isPrivateAddress(a.address));
      if (bad || list.length === 0) return cb(new Error(bad ? `refused: ${hostname} resolves to a private address` : `no address for ${hostname}`));
      if (options.all) cb(null, list);
      else cb(null, list[0]!.address, list[0]!.family);
    });
  }) as unknown as typeof dnsLookup;
}

/** POST a signed body. Never follows redirects. Reads at most 4 KB of the response. */
export function postWebhook(url: string, body: string, headers: Record<string, string>, opts: { allowPrivate: boolean; timeoutMs: number }): Promise<PostResult> {
  const problem = webhookUrlProblem(url, { allowPrivate: opts.allowPrivate });
  if (problem) return Promise.resolve({ status: null, error: `refused: ${problem}` });
  const u = new URL(url);
  const literal = u.hostname.replace(/^\[|\]$/g, '');
  if (!opts.allowPrivate && isIP(literal) && isPrivateAddress(literal)) {
    return Promise.resolve({ status: null, error: 'refused: private address' });
  }
  const lib = u.protocol === 'https:' ? https : http;
  return new Promise((resolve) => {
    let settled = false;
    const done = (r: PostResult) => { if (!settled) { settled = true; resolve(r); } };
    const req = lib.request(u, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), 'User-Agent': 'Signal-Webhooks/1.0' },
      lookup: guardedLookup(opts.allowPrivate),
      timeout: opts.timeoutMs,
    }, (res) => {
      let n = 0;
      res.on('data', (c: Buffer) => { n += c.length; if (n > 4096) res.destroy(); });
      res.on('end', () => done({ status: res.statusCode ?? null, error: null }));
      res.on('close', () => done({ status: res.statusCode ?? null, error: null }));
      res.on('error', () => done({ status: res.statusCode ?? null, error: null }));
    });
    req.on('timeout', () => { req.destroy(new Error(`timed out after ${opts.timeoutMs} ms`)); });
    req.on('error', (e) => done({ status: null, error: String(e.message).slice(0, 300) }));
    req.end(body);
  });
}

interface Claimed { id: string; endpoint_id: string; url: string; secret_enc: string; payload: Record<string, unknown>; event_type: string; event_id: string; attempts: number }

export async function deliverWebhooks(
  db: Db, orgId: string, env: WebhookEnv, post: typeof postWebhook = postWebhook,
): Promise<{ delivered: number; failed: number; retrying: number }> {
  const stats = { delivered: 0, failed: 0, retrying: 0 };
  const now = env.now ?? (() => new Date());
  const [due] = await withTenant(db, system(orgId), async (tx) => rowsOf<{ n: number }>(await tx.execute(sql`
    SELECT count(*)::int AS n FROM webhook_deliveries
    WHERE organization_id = ${orgId} AND (status = 'pending' AND next_attempt_at <= ${now().toISOString()}::timestamptz
      OR status = 'sending' AND last_attempt_at < now() - interval '10 minutes')`)));
  if (!due?.n) return stats;
  // Resolve the key before claiming: without it nothing can be signed, so no attempt is used up.
  const root = env.keyRoot ?? rootKeyFromEnv();
  const claimed = await withTenant(db, system(orgId), async (tx) => {
    // Interrupted mid-send (crash): try again. Receivers de-duplicate on the event id.
    await tx.execute(sql`
      UPDATE webhook_deliveries SET status = 'pending', next_attempt_at = now()
      WHERE organization_id = ${orgId} AND status = 'sending' AND last_attempt_at < now() - interval '10 minutes'`);
    const rows = rowsOf<Claimed>(await tx.execute(sql`
      SELECT d.id, d.endpoint_id, e.url, e.secret_enc, d.payload, d.event_type, d.event_id, d.attempts
      FROM webhook_deliveries d
      JOIN webhook_endpoints e ON e.organization_id = d.organization_id AND e.id = d.endpoint_id
      WHERE d.organization_id = ${orgId} AND d.status = 'pending' AND d.next_attempt_at <= ${now().toISOString()}::timestamptz AND e.active
      ORDER BY d.next_attempt_at, d.id
      LIMIT ${env.batch ?? 20}
      FOR UPDATE OF d SKIP LOCKED`));
    for (const r of rows) {
      await tx.execute(sql`
        UPDATE webhook_deliveries SET status = 'sending', attempts = attempts + 1, last_attempt_at = now() WHERE id = ${r.id}`);
    }
    return rows;
  });
  if (claimed.length === 0) return stats;

  for (const d of claimed) {
    const attempt = d.attempts + 1;
    let result: PostResult;
    try {
      const secret = decryptSecret(d.secret_enc, 'webhook', d.endpoint_id, root);
      const body = JSON.stringify(d.payload);
      const t = Math.floor(now().getTime() / 1000);
      result = await post(d.url, body, {
        [SIGNATURE_HEADER]: signWebhook(secret, body, t), 'X-Signal-Event': d.event_type, 'X-Signal-Delivery': d.event_id,
      }, { allowPrivate: env.allowPrivate, timeoutMs: env.timeoutMs ?? 10_000 });
    } catch (e) {
      result = { status: null, error: e instanceof Error ? e.message : String(e) };
    }
    const outcome = result.status != null ? webhookOutcome(result.status) : result.error?.startsWith('refused') ? 'give_up' : 'retry';
    const delay = outcome === 'retry' ? webhookRetryDelayMs(attempt) : null;
    const status = outcome === 'delivered' ? 'delivered' : delay == null ? 'failed' : 'pending';
    const error = outcome === 'delivered' ? null : result.error ?? `HTTP ${result.status}`;
    await withTenant(db, system(orgId), (tx) => tx.execute(sql`
      UPDATE webhook_deliveries SET status = ${status}, last_status_code = ${result.status}::int, last_error = ${error}::text,
        delivered_at = CASE WHEN ${status}::text = 'delivered' THEN now() ELSE NULL END,
        next_attempt_at = CASE WHEN ${status}::text = 'pending' THEN ${now().toISOString()}::timestamptz + make_interval(secs => ${(delay ?? 0) / 1000}::double precision) ELSE next_attempt_at END
      WHERE id = ${d.id}`));
    if (status === 'delivered') stats.delivered++;
    else if (status === 'failed') stats.failed++;
    else stats.retrying++;
  }
  return stats;
}
