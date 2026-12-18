import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { rowsOf, withTenant, type Db, type Tx } from './tenant';

/**
 * API keys for the /api/v1 REST API.
 *
 *   sig_<prefix>_<secret>   prefix: 12 alphanumerics (public lookup handle, shown in the UI)
 *                           secret: 32 random bytes, base64url
 *
 * Only SHA-256 of the whole key is stored, so a database leak does not reveal usable keys. The key
 * is shown once when created.
 */
const PREFIX_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const KEY_RE = /^sig_([A-Za-z0-9]{12})_([A-Za-z0-9_-]{43})$/;

export type ApiScope = 'read' | 'write';

export function hashApiKey(key: string): Buffer {
  return createHash('sha256').update(key).digest();
}

export function generateApiKey(): { key: string; prefix: string; hash: Buffer } {
  const bytes = randomBytes(12);
  let prefix = '';
  for (const b of bytes) prefix += PREFIX_ALPHABET[b % PREFIX_ALPHABET.length];
  const key = `sig_${prefix}_${randomBytes(32).toString('base64url')}`;
  return { key, prefix, hash: hashApiKey(key) };
}

export function parseApiKey(raw: string): { prefix: string } | null {
  const m = KEY_RE.exec(raw.trim());
  return m ? { prefix: m[1]! } : null;
}

export interface ApiKeyPrincipal {
  keyId: string;
  orgId: string;
  groupId: string;
  orgSlug: string;
  scope: ApiScope;
}

/** Resolves a bearer key to its business. Constant-time hash comparison; revoked keys never match. */
export async function authenticateApiKey(db: Db, raw: string): Promise<ApiKeyPrincipal | null> {
  const parsed = parseApiKey(raw);
  if (!parsed) return null;
  const [row] = await withTenant(db, { userId: null, groupId: null, orgIds: [] }, async (tx) =>
    rowsOf<{ key_id: string; organization_id: string; group_id: string; key_hash: string | Uint8Array; scope: ApiScope; org_slug: string }>(
      await tx.execute(sql`SELECT key_id, organization_id, group_id, encode(key_hash, 'hex') AS key_hash, scope, org_slug
                           FROM resolve_api_key(${parsed.prefix})`)));
  if (!row) return null;
  const stored = Buffer.from(String(row.key_hash), 'hex');
  const given = hashApiKey(raw.trim());
  if (stored.length !== given.length || !timingSafeEqual(stored, given)) return null;
  return { keyId: row.key_id, orgId: row.organization_id, groupId: row.group_id, orgSlug: row.org_slug, scope: row.scope };
}

/**
 * Fixed-window rate limit per key. Counts this request and reports whether it is within the limit.
 * Also records last-used time (at most once a minute per key, to keep writes low).
 */
export async function hitApiRateLimit(
  tx: Tx, p: Pick<ApiKeyPrincipal, 'keyId' | 'orgId'>, limitPerWindow: number, windowSec = 60, now = new Date(),
): Promise<{ allowed: boolean; remaining: number; resetAt: Date }> {
  const start = new Date(Math.floor(now.getTime() / (windowSec * 1000)) * windowSec * 1000);
  const [r] = rowsOf<{ count: number }>(await tx.execute(sql`
    INSERT INTO api_rate_windows (key_id, organization_id, window_start, count)
    VALUES (${p.keyId}, ${p.orgId}, ${start.toISOString()}::timestamptz, 1)
    ON CONFLICT (key_id, window_start) DO UPDATE SET count = api_rate_windows.count + 1
    RETURNING count`));
  const count = r?.count ?? 1;
  await tx.execute(sql`
    UPDATE api_keys SET last_used_at = now()
    WHERE organization_id = ${p.orgId} AND id = ${p.keyId}
      AND (last_used_at IS NULL OR last_used_at < now() - interval '1 minute')`);
  if (count === 1) {
    // Opportunistic clean-up of old windows for this key.
    await tx.execute(sql`
      DELETE FROM api_rate_windows WHERE key_id = ${p.keyId} AND window_start < ${start.toISOString()}::timestamptz - interval '1 hour'`);
  }
  return { allowed: count <= limitPerWindow, remaining: Math.max(0, limitPerWindow - count), resetAt: new Date(start.getTime() + windowSec * 1000) };
}
