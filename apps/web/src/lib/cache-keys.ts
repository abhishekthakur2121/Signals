/**
 * Cache keys and tags for short-lived report caching (see cache.ts). Kept free of Next imports so
 * the tenant-safety rules can be unit tested.
 *
 * A cached result is only ever reused for the exact same data scope: the key holds the group and
 * the sorted list of businesses the reader may see (RLS gives everyone with that scope identical
 * rows), so a user who can see fewer businesses can never be served a wider result.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface CacheScope { groupId: string | null; orgIds: readonly string[] }

export function scopeKey(s: CacheScope): string {
  const ids = [...new Set(s.orgIds)].sort();
  for (const id of ids) if (!UUID.test(id)) throw new Error('Invalid organization id in cache scope');
  if (s.groupId && !UUID.test(s.groupId)) throw new Error('Invalid group id in cache scope');
  return `g:${s.groupId ?? '-'}|o:${ids.join(',')}`;
}

/** Everything cached for a business: invalidated when its campaigns or contacts change. */
export const bizTag = (orgId: string) => `biz:${orgId}`;
/** One campaign's report. */
export const campaignTag = (campaignId: string) => `campaign:${campaignId}`;

export function overviewKey(s: CacheScope, days: number): string[] {
  return ['overview', scopeKey(s), String(days)];
}
export function campaignReportKey(s: CacheScope, campaignId: string): string[] {
  if (!UUID.test(campaignId)) throw new Error('Invalid campaign id');
  return ['campaign-report', scopeKey(s), campaignId];
}
/** Analytics & reports: one report computation (kind + its parameters, which hold only ids, dates and enums). */
export function reportKey(s: CacheScope, kind: string, args: unknown): string[] {
  if (!/^[a-z][a-z0-9-]{0,40}$/.test(kind)) throw new Error('Invalid report kind');
  return ['report', scopeKey(s), kind, JSON.stringify(args)];
}
export const scopeTags = (s: CacheScope) => [...new Set(s.orgIds)].sort().map(bizTag);

/** Seconds a report may be served from cache. REPORT_CACHE_SECONDS=0 turns caching off. */
export function reportTtl(env: Record<string, string | undefined> = process.env): number {
  const v = Number(env.REPORT_CACHE_SECONDS ?? 30);
  return Number.isFinite(v) && v >= 0 ? Math.min(Math.floor(v), 600) : 30;
}
