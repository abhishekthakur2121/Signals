import 'server-only';
import type { TenantContext } from '@signal/db';
import { revalidateTag, unstable_cache } from 'next/cache';
import { bizTag, campaignReportKey, campaignTag, overviewKey, reportTtl, scopeTags } from './cache-keys';
import { getCampaignReport, getOverview } from './queries';

/**
 * Dashboard and campaign-report reads are the heaviest queries in the app and change at most every
 * few seconds (the worker rebuilds rollups each minute). They are cached for REPORT_CACHE_SECONDS
 * (default 30) per data scope, and dropped immediately when a campaign starts, pauses, resumes or is
 * cancelled, or contacts are added or imported. Access checks (can()) still run on every request
 * before a cached result is shown; recipient-level data is never cached.
 */
export async function cachedOverview(ctx: TenantContext, days = 30) {
  const ttl = reportTtl();
  if (ttl === 0) return getOverview(ctx, days);
  const scope = { groupId: ctx.groupId, orgIds: ctx.orgIds };
  return unstable_cache(() => getOverview(ctx, days), overviewKey(scope, days), { revalidate: ttl, tags: scopeTags(scope) })();
}

export async function cachedCampaignReport(ctx: TenantContext, campaignId: string) {
  const ttl = reportTtl();
  if (ttl === 0) return getCampaignReport(ctx, campaignId);
  const scope = { groupId: ctx.groupId, orgIds: ctx.orgIds };
  return unstable_cache(() => getCampaignReport(ctx, campaignId), campaignReportKey(scope, campaignId), {
    revalidate: ttl, tags: [campaignTag(campaignId), ...scopeTags(scope)],
  })();
}

/** After a change to a business's campaigns or contacts. */
export function invalidateBusiness(orgId: string, campaignId?: string) {
  revalidateTag(bizTag(orgId));
  if (campaignId) revalidateTag(campaignTag(campaignId));
}
