import {
  checkDomainDns, decideAbWinners, domainsToCheck, runAutoPause, saveDnsReport, systemResolver, withTenant,
  type Db, type DnsResolver, type TenantContext,
} from '@signal/db';
import { CURRENT_RULESET } from '@signal/engagement';

/**
 * Deliverability jobs for one business, run by the worker on timers:
 *   safety   auto-pause campaigns / mailboxes over the bounce, complaint or unsubscribe limits
 *            and pick A/B subject winners that are due
 *   dns      re-check SPF, DKIM, DMARC and MX for domains not checked recently
 */
const system = (orgId: string): TenantContext => ({ userId: null, groupId: null, orgIds: [orgId] });

export async function runSafety(db: Db, orgId: string, appOrigin: string, now = new Date()) {
  return withTenant(db, system(orgId), async (tx) => {
    const paused = await runAutoPause(tx, orgId, now, appOrigin);
    const winners = await decideAbWinners(tx, orgId, CURRENT_RULESET.version, now);
    return { campaignsPaused: paused.campaigns.length, mailboxesPaused: paused.mailboxes.length, winners };
  });
}

export interface DnsEnv { resolver: DnsResolver; timeoutMs: number; maxAgeHours: number }

export function dnsEnvFrom(env: Record<string, string | undefined>): DnsEnv {
  const timeoutMs = Math.min(Math.max(Number(env.DNS_TIMEOUT_MS ?? 4000) || 4000, 500), 30_000);
  const servers = (env.DNS_SERVERS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  return {
    resolver: systemResolver({ timeoutMs, servers }), timeoutMs,
    maxAgeHours: Math.min(Math.max(Number(env.DNS_CHECK_HOURS ?? 24) || 24, 1), 24 * 30),
  };
}

/** DNS lookups run outside any transaction; each result is saved in its own short one. */
export async function refreshDns(db: Db, orgId: string, env: DnsEnv): Promise<number> {
  const targets = await withTenant(db, system(orgId), (tx) => domainsToCheck(tx, orgId, { maxAgeHours: env.maxAgeHours }));
  for (const d of targets) {
    const report = await checkDomainDns(d, env.resolver, env.timeoutMs + 1000);
    await withTenant(db, system(orgId), (tx) => saveDnsReport(tx, orgId, d.id, report));
  }
  return targets.length;
}
