import 'server-only';
import { authenticateApiKey, hitApiRateLimit, withTenant, type ApiKeyPrincipal, type ApiScope, type TenantContext } from '@signal/db';
import { NextResponse } from 'next/server';
import { db } from './db';

/**
 * Authentication for /api/v1 (the business REST API). Requests carry
 *   Authorization: Bearer sig_<prefix>_<secret>
 * and never use the session cookie. Each key belongs to one business; every query runs in
 * withTenant() narrowed to that business, so a key can never read another business's data.
 */
const LIMIT = Math.min(Math.max(Number(process.env.API_RATE_LIMIT_PER_MINUTE ?? 120) || 120, 1), 10_000);

const BASE_HEADERS = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };

export function apiJson(body: unknown, status = 200, headers: Record<string, string> = {}): NextResponse {
  return NextResponse.json(body, { status, headers: { ...BASE_HEADERS, ...headers } });
}

export const apiError = (status: number, error: string, message: string, headers: Record<string, string> = {}) =>
  apiJson({ error, message }, status, headers);

export interface ApiCall { key: ApiKeyPrincipal; ctx: TenantContext; headers: Record<string, string> }

export async function apiAuth(req: Request, need: ApiScope): Promise<ApiCall | NextResponse> {
  const auth = req.headers.get('authorization') ?? '';
  const m = /^Bearer\s+(\S{1,200})$/i.exec(auth.trim());
  if (!m) return apiError(401, 'unauthorized', 'Send your API key as: Authorization: Bearer <key>', { 'WWW-Authenticate': 'Bearer' });
  const key = await authenticateApiKey(db(), m[1]!);
  if (!key) return apiError(401, 'unauthorized', 'The API key is not valid or has been revoked.', { 'WWW-Authenticate': 'Bearer error="invalid_token"' });
  if (need === 'write' && key.scope !== 'write') return apiError(403, 'forbidden', 'This API key is read-only.');
  const ctx: TenantContext = { userId: null, groupId: key.groupId, orgIds: [key.orgId] };
  const rl = await withTenant(db(), ctx, (tx) => hitApiRateLimit(tx, key, LIMIT));
  const headers = {
    'X-RateLimit-Limit': String(LIMIT), 'X-RateLimit-Remaining': String(rl.remaining),
    'X-RateLimit-Reset': String(Math.ceil(rl.resetAt.getTime() / 1000)),
  };
  if (!rl.allowed) {
    return apiError(429, 'rate_limited', `Too many requests. The limit is ${LIMIT} per minute per key.`,
      { ...headers, 'Retry-After': String(Math.max(1, Math.ceil((rl.resetAt.getTime() - Date.now()) / 1000))) });
  }
  return { key, ctx, headers };
}

/** Opaque keyset cursor: (created_at, id) of the last row returned. */
export function encodeCursor(createdAt: string | Date, id: string): string {
  return Buffer.from(`${new Date(createdAt).toISOString()}|${id}`).toString('base64url');
}

export function decodeCursor(c: string | null): { at: string; id: string } | null | 'invalid' {
  if (!c) return null;
  const [at, id] = Buffer.from(c.slice(0, 200), 'base64url').toString('utf8').split('|');
  if (!at || !id || Number.isNaN(Date.parse(at)) || !/^[0-9a-f-]{36}$/i.test(id)) return 'invalid';
  return { at, id };
}

export function pageLimit(v: string | null, def = 50): number {
  const n = Number(v ?? def);
  return Number.isInteger(n) && n >= 1 ? Math.min(n, 200) : def;
}
