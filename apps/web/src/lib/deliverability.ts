import 'server-only';
import {
  getDeliverabilitySettings, mailboxLimitToday, parseSendWindow, rowsOf, variantReport, warmupDay, warmupDaysLeft, warmupOf, withTenant,
  type DnsReport, type MailboxWarmupRow, type SafetySettings, type TenantContext, type VariantReportRow,
} from '@signal/db';
import { CURRENT_RULESET } from '@signal/engagement';
import { sql } from 'drizzle-orm';
import { db } from './db';

export interface DomainHealth {
  id: string; domain: string; dkimSelector: string | null; spfInclude: string | null; checkedAt: string | null;
  status: { spf: string; dkim: string; dmarc: string; mx: string };
  report: DnsReport | null;
}
export interface MailboxHealth {
  id: string; address: string; status: string; pausedReason: string | null; dailyLimit: number; limitToday: number; sentToday: number;
  warmup: { startDate: string; startVolume: number; growthPct: number; target: number | null; day: number; daysLeft: number | null } | null;
  rolling: { sent: number; hard: number; complaints: number; unsubs: number };
}
export interface TrendPoint { day: string; accepted: number; hard: number; complaints: number; unsubs: number }
export interface AlertItem { id: string; severity: 'info' | 'warning' | 'critical'; title: string; target: string; action: string; source: string; createdAt: string }

export interface DeliverabilityData {
  settings: SafetySettings; domains: DomainHealth[]; mailboxes: MailboxHealth[]; trend: TrendPoint[]; alerts: AlertItem[];
}

export async function loadDeliverability(ctx: TenantContext, orgId: string, now = new Date()): Promise<DeliverabilityData> {
  return withTenant(db(), ctx, async (tx) => {
    const settings = await getDeliverabilitySettings(tx, orgId);
    const domains = rowsOf<{
      id: string; domain: string; dkim_selector: string | null; spf_include: string | null; dns_checked_at: string | null;
      spf_status: string; dkim_status: string; dmarc_status: string; mx_status: string; dns_results: DnsReport | string | null;
    }>(await tx.execute(sql`
      SELECT id, domain, dkim_selector, spf_include, dns_checked_at, spf_status, dkim_status, dmarc_status, mx_status, dns_results
      FROM sending_domains WHERE organization_id = ${orgId} ORDER BY domain`));

    const boxes = rowsOf<MailboxWarmupRow & {
      id: string; address: string; status: string; paused_reason: string | null; sent_today: number;
      sent: number; hard: number; complaints: number; unsubs: number;
    }>(await tx.execute(sql`
      SELECT mb.id, mb.address, mb.status, mb.paused_reason, mb.daily_limit,
             mb.warmup_start_date::text AS warmup_start_date, mb.warmup_start_volume, mb.warmup_growth_pct, mb.warmup_target,
             (SELECT count(*)::int FROM messages m
              WHERE m.organization_id = mb.organization_id AND m.mailbox_id = mb.id AND m.status IN ('dispatching', 'accepted', 'unknown')
                AND COALESCE(m.accepted_at, m.dispatch_started_at, m.created_at) >= date_trunc('day', now())) AS sent_today,
             COALESCE(s.sent, 0) AS sent, COALESCE(s.hard, 0) AS hard, COALESCE(s.complaints, 0) AS complaints, COALESCE(s.unsubs, 0) AS unsubs
      FROM mailboxes mb
      LEFT JOIN LATERAL (
        SELECT count(*)::int AS sent,
          count(*) FILTER (WHERE m.bounce_type = 'hard')::int AS hard,
          count(*) FILTER (WHERE EXISTS (SELECT 1 FROM inbound_events i WHERE i.organization_id = m.organization_id AND i.message_id = m.id AND i.type = 'complaint'))::int AS complaints,
          count(*) FILTER (WHERE EXISTS (SELECT 1 FROM inbound_events i WHERE i.organization_id = m.organization_id AND i.message_id = m.id AND i.type = 'unsubscribe'))::int AS unsubs
        FROM messages m
        WHERE m.organization_id = mb.organization_id AND m.mailbox_id = mb.id AND (m.accepted_at IS NOT NULL OR m.bounce_type IS NOT NULL)
          AND COALESCE(m.accepted_at, m.dispatch_started_at, m.created_at) >= now() - make_interval(days => ${settings.rollingDays})
      ) s ON true
      WHERE mb.organization_id = ${orgId} ORDER BY mb.address`));

    // Daily rates from the campaign summaries (current classification rules), last 30 days.
    const trend = rowsOf<TrendPoint>(await tx.execute(sql`
      SELECT r.day::text AS day, sum(r.accepted)::int AS accepted, sum(r.hard_bounces)::int AS hard,
             sum(r.complaints)::int AS complaints, sum(r.unsubscribes)::int AS unsubs
      FROM rollup_campaign_daily r
      WHERE r.organization_id = ${orgId} AND r.day >= current_date - 29
        AND r.ruleset_version = (SELECT max(version) FROM engagement_rulesets WHERE is_current)
      GROUP BY r.day ORDER BY r.day`));

    const alerts = rowsOf<AlertItem>(await tx.execute(sql`
      SELECT id, severity, title, target, action, source, created_at::text AS "createdAt"
      FROM deliverability_alerts WHERE organization_id = ${orgId} AND resolved_at IS NULL
      ORDER BY CASE severity WHEN 'critical' THEN 0 WHEN 'warning' THEN 1 ELSE 2 END, created_at DESC LIMIT 50`));

    return {
      settings,
      domains: domains.map((d) => ({
        id: d.id, domain: d.domain, dkimSelector: d.dkim_selector, spfInclude: d.spf_include, checkedAt: d.dns_checked_at,
        status: { spf: d.spf_status, dkim: d.dkim_status, dmarc: d.dmarc_status, mx: d.mx_status },
        report: typeof d.dns_results === 'string' ? (JSON.parse(d.dns_results) as DnsReport) : d.dns_results,
      })),
      mailboxes: boxes.map((b) => {
        const w = warmupOf(b);
        return {
          id: b.id, address: b.address, status: b.status, pausedReason: b.paused_reason, dailyLimit: b.daily_limit,
          limitToday: mailboxLimitToday(b, now), sentToday: b.sent_today,
          warmup: w ? {
            startDate: String(b.warmup_start_date), startVolume: w.startVolume, growthPct: w.growthPct, target: w.target,
            day: (warmupDay(w, now) ?? 0) + 1, daysLeft: warmupDaysLeft(w, now, b.daily_limit),
          } : null,
          rolling: { sent: b.sent, hard: b.hard, complaints: b.complaints, unsubs: b.unsubs },
        };
      }),
      trend,
      alerts,
    };
  });
}

export interface CampaignDeliverability {
  pausedReason: string | null;
  sendWindow: { days: number[]; start: string; end: string } | null;
  ab: { testPct: number | null; waitHours: number; decidedAt: string | null; held: number; variants: VariantReportRow[] } | null;
}

/** Auto-pause reason, send window and A/B results for one campaign's report. */
export async function loadCampaignDeliverability(ctx: TenantContext, orgId: string, campaignId: string): Promise<CampaignDeliverability | null> {
  return withTenant(db(), { ...ctx, orgIds: [orgId] }, async (tx) => {
    const [c] = rowsOf<{ paused_reason: string | null; send_window: unknown; subject_variants: string[] | null; ab_test_pct: number | null; ab_wait_hours: number; ab_decided_at: string | null; held: number }>(await tx.execute(sql`
      SELECT cp.paused_reason, cp.send_window, cp.subject_variants, cp.ab_test_pct, cp.ab_wait_hours, cp.ab_decided_at::text AS ab_decided_at,
             (SELECT count(*)::int FROM messages m WHERE m.organization_id = cp.organization_id AND m.campaign_id = cp.id
                AND m.kind = 'campaign' AND m.status = 'queued' AND m.ab_variant IS NULL AND m.scheduled_for = 'infinity') AS held
      FROM campaigns cp WHERE cp.organization_id = ${orgId} AND cp.id = ${campaignId}`));
    if (!c) return null;
    const win = parseSendWindow(typeof c.send_window === 'string' ? JSON.parse(c.send_window) : c.send_window);
    return {
      pausedReason: c.paused_reason,
      sendWindow: win,
      ab: c.subject_variants ? {
        testPct: c.ab_test_pct, waitHours: c.ab_wait_hours, decidedAt: c.ab_decided_at, held: c.held,
        variants: await variantReport(tx, orgId, campaignId, CURRENT_RULESET.version),
      } : null,
    };
  });
}
