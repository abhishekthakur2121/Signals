import 'server-only';
import { CURRENT_RULESET } from '@signal/engagement';
import {
  aggregate, audienceReport, bucketKeys, bucketLabel, bucketUnit, businessComparison, campaignComparison, DIMENSION_LABEL,
  effectiveDailyLimit, filterOptions, funnel, isTimeDimension, leadsReport, mailboxReport, METRICS, metricValue, openTracking,
  sendTimeHeatmap, totals, warmupDay, warmupDaysLeft, warmupOf, withTenant, workflowReport,
  type AggRow, type DateRange, type MetricCounts, type MetricDef, type ReportConfig, type ReportFilters, type TenantContext, type TimeUnit,
} from '@signal/db';
import { unstable_cache } from 'next/cache';
import type { Actor } from './auth/actor';
import { can, type Scope } from './auth/permissions';
import { reportKey, reportTtl, scopeTags } from './cache-keys';
import { db } from './db';
import type { ReportParams, TabKey } from './report-params';
import { ptsDelta, rate, type BizCell, type Col, type Row, type TableData } from './report-tables';

export const RS = CURRENT_RULESET.version;
type OrgScope = Exclude<Scope, { kind: 'not_found' | 'denied' }>;

// ───────────────────────── permissions ─────────────────────────

/** Viewing reports: aggregate numbers only (every role has it). */
export const canViewReports = (a: Actor, s: OrgScope) => (s.kind === 'group' ? !!a.groupRole : can(a, s.org.id, 'view_aggregates'));
/** CSV/PDF export, saving reports and scheduling emails: the export permission (owners, admins, analysts, group roles). */
export const canExportReports = (a: Actor, s: OrgScope) => (s.kind === 'group' ? !!a.groupRole : can(a, s.org.id, 'export'));
/** Cross-business comparison: group view, or anyone who can open more than one business. */
export const canCompareBusinesses = (a: Actor, s: OrgScope) => s.kind === 'group' || a.orgIds.length > 1;

// ───────────────────────── cache ─────────────────────────

/**
 * Report results are cached for REPORT_CACHE_SECONDS per data scope and parameters (like the
 * overview), and dropped with the business tag when campaigns or contacts change.
 */
async function cached<T>(ctx: TenantContext, kind: string, args: unknown, fn: () => Promise<T>): Promise<T> {
  const ttl = reportTtl();
  if (ttl === 0) return fn();
  const scope = { groupId: ctx.groupId, orgIds: ctx.orgIds };
  return unstable_cache(fn, reportKey(scope, kind, args), { revalidate: ttl, tags: scopeTags(scope) })();
}

const run = <T>(ctx: TenantContext, fn: Parameters<typeof withTenant<T>>[2]) => withTenant(db(), ctx, fn);
const rangeArg = (r: DateRange) => ({ from: r.from, to: r.to });

// ───────────────────────── tab data ─────────────────────────

export interface PerformanceData { cur: MetricCounts; prev: MetricCounts | null; open: { on: number; total: number }; unit: TimeUnit; trend: AggRow[] }
export interface CampaignsData { rows: Awaited<ReturnType<typeof campaignComparison>> }
export interface FunnelData { cur: Awaited<ReturnType<typeof funnel>>; prev: Awaited<ReturnType<typeof funnel>> | null }
export interface LeadsData { cur: Awaited<ReturnType<typeof leadsReport>>; prev: Awaited<ReturnType<typeof leadsReport>> | null }
export interface AudienceData {
  cur: Awaited<ReturnType<typeof audienceReport>>; prev: Awaited<ReturnType<typeof audienceReport>> | null; unit: TimeUnit;
  tags: AggRow[]; zones: AggRow[]; split: AggRow[] | null;
}
export interface SendTimeData { cells: Awaited<ReturnType<typeof sendTimeHeatmap>>; prevTotal: number | null }
export interface MailboxData { rows: Awaited<ReturnType<typeof mailboxReport>> }
export interface WorkflowData { rows: Awaited<ReturnType<typeof workflowReport>> }
export interface BusinessData { rows: Awaited<ReturnType<typeof businessComparison>>; prev: AggRow[] | null; unit: TimeUnit; keys: string[] }

export interface TabDataMap {
  performance: PerformanceData; campaigns: CampaignsData; funnel: FunnelData; leads: LeadsData; audience: AudienceData;
  sendtime: SendTimeData; mailboxes: MailboxData; workflows: WorkflowData; businesses: BusinessData;
}

/** Data for one report tab. ctx must already be the right scope (see businessesCtx for the Businesses tab). */
export async function loadTab<K extends TabKey>(ctx: TenantContext, tab: K, p: ReportParams): Promise<TabDataMap[K]> {
  const r = p.range, prev = p.compare ? r.prev : null, f = p.filters;
  const args = { r: rangeArg(r), cmp: p.compare, f, seg: tab === 'audience' ? p.seg : null, rs: RS };
  const unit = bucketUnit(r.days);
  const load = async (): Promise<TabDataMap[TabKey]> => {
    switch (tab) {
      case 'performance': return run(ctx, async (tx) => ({
        cur: await totals(tx, r, f, RS), prev: prev ? await totals(tx, prev, f, RS) : null,
        open: await openTracking(tx, f), unit, trend: await aggregate(tx, r, unit, f, RS, 2000),
      }));
      case 'campaigns': return run(ctx, async (tx) => ({ rows: await campaignComparison(tx, r, f, RS) }));
      case 'funnel': return run(ctx, async (tx) => ({ cur: await funnel(tx, r, f, RS), prev: prev ? await funnel(tx, prev, f, RS) : null }));
      case 'leads': return run(ctx, async (tx) => ({ cur: await leadsReport(tx, r, f), prev: prev ? await leadsReport(tx, prev, f) : null }));
      case 'audience': return run(ctx, async (tx) => ({
        cur: await audienceReport(tx, r, unit, f), prev: prev ? await audienceReport(tx, prev, unit, f) : null, unit,
        tags: await aggregate(tx, r, 'tag', f, RS, 100), zones: await aggregate(tx, r, 'timezone', f, RS, 100),
        split: p.seg ? await aggregate(tx, r, { tagSplit: p.seg }, f, RS) : null,
      }));
      case 'sendtime': return run(ctx, async (tx) => {
        const cells = await sendTimeHeatmap(tx, r, f, RS);
        const prevCells = prev ? await sendTimeHeatmap(tx, prev, f, RS) : null;
        return { cells, prevTotal: prevCells ? prevCells.reduce((s, c) => s + c.clicks + c.replies, 0) : null };
      });
      case 'mailboxes': return run(ctx, async (tx) => ({ rows: await mailboxReport(tx, r, f, RS) }));
      case 'workflows': return run(ctx, async (tx) => ({ rows: await workflowReport(tx, r, f, RS) }));
      case 'businesses': return run(ctx, async (tx) => ({
        rows: await businessComparison(tx, r, unit, RS), prev: prev ? await aggregate(tx, prev, 'business', {}, RS) : null,
        unit, keys: bucketKeys(r, unit),
      }));
    }
    throw new Error('unknown tab');
  };
  return cached(ctx, `tab-${tab}`, args, load) as Promise<TabDataMap[K]>;
}

export async function loadFilterOptions(ctx: TenantContext) {
  return cached(ctx, 'filter-options', {}, () => run(ctx, (tx) => filterOptions(tx)));
}

/** Rows (and previous-period rows) for a saved/custom report definition over a range. */
export async function loadCustomReport(ctx: TenantContext, c: ReportConfig, r: DateRange & { prev: DateRange }) {
  const args = { c, r: rangeArg(r), rs: RS };
  return cached(ctx, 'custom', args, () => run(ctx, async (tx) => ({
    total: await totals(tx, r, c.filters, RS),
    prevTotal: c.compare ? await totals(tx, r.prev, c.filters, RS) : null,
    rows: await aggregate(tx, r, c.dimension, c.filters, RS, 1000),
    prevRows: c.compare && !isTimeDimension(c.dimension) ? await aggregate(tx, r.prev, c.dimension, c.filters, RS, 1000) : null,
  })));
}

// ───────────────────────── tables ─────────────────────────

export interface Names { get(id: string): { name: string; color: string; slug: string } | undefined }
const bizCell = (names: Names, id: string): BizCell => {
  const b = names.get(id);
  return { name: b?.name ?? 'Unknown', color: b?.color ?? '#888' };
};

const C = {
  sent: { key: 'sent', label: 'Sent', type: 'int' } as Col,
  delivered: { key: 'delivered', label: 'Delivered', type: 'int' } as Col,
  gcr: { key: 'gcr', label: 'Genuine click rate', type: 'pct', strong: true, good: 'up', tip: 'Emails with a click classed likely human ÷ delivered' } as Col,
  gor: { key: 'gor', label: 'Genuine open rate', type: 'pct', good: 'up', tip: 'Only businesses with open tracking on' } as Col,
  rr: { key: 'rr', label: 'Reply rate', type: 'pct', strong: true, good: 'up' } as Col,
  br: { key: 'br', label: 'Bounce rate', type: 'pct', good: 'down' } as Col,
  cr: { key: 'cr', label: 'Complaint rate', type: 'pct', good: 'down' } as Col,
  ur: { key: 'ur', label: 'Unsubscribe rate', type: 'pct', good: 'down' } as Col,
  bot: { key: 'bot', label: 'Bot clicks filtered out', type: 'int', muted: true, tip: 'Scanner and bot clicks: never counted as engagement' } as Col,
  leads: { key: 'leads', label: 'Leads', type: 'int' } as Col,
};

function metricCells(c: MetricCounts): Row {
  return {
    sent: c.sent, delivered: c.delivered, gcr: rate(c.genuineClicks, c.delivered), gor: rate(c.genuineOpens, c.deliveredOpenTracked),
    rr: rate(c.replies, c.delivered), br: rate(c.bounces, c.sent), cr: rate(c.complaints, c.delivered), ur: rate(c.unsubscribes, c.delivered),
    bot: c.botClicks, leads: c.leads, gc: c.genuineClicks, replies: c.replies,
  };
}

/** Time series with every bucket present (zeros where nothing was sent). */
export function fillSeries(rows: AggRow[], r: DateRange, unit: TimeUnit): AggRow[] {
  return bucketKeys(r, unit).map((k) => rows.find((x) => x.key === k) ?? {
    key: k, label: k, color: null, sent: 0, delivered: 0, bounces: 0, hardBounces: 0, genuineClicks: 0, genuineClickEvents: 0,
    deliveredOpenTracked: 0, genuineOpens: 0, botClicks: 0, uncertainClicks: 0, replies: 0, unsubscribes: 0, complaints: 0, leads: 0, qualified: 0, won: 0,
  });
}

const STATUS_LABEL: Record<string, string> = { engaged: 'Warming up', new: 'New', contacted: 'Contacted', qualified: 'Qualified', won: 'Won', lost: 'Lost' };
const SOURCE_LABEL: Record<string, string> = { outbound: 'Outbound email', inbound: 'Website form', manual: 'Added by hand' };
export const DOW = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
export const statusLabel = (s: string) => STATUS_LABEL[s] ?? s;
export const sourceLabel = (s: string) => SOURCE_LABEL[s] ?? s;

export function warmupStage(m: { dailyLimit: number; warmupStartDate: string | null; warmupStartVolume: number; warmupGrowthPct: number; warmupTarget: number | null }, now = new Date()) {
  const row = { daily_limit: m.dailyLimit, warmup_start_date: m.warmupStartDate, warmup_start_volume: m.warmupStartVolume, warmup_growth_pct: m.warmupGrowthPct, warmup_target: m.warmupTarget };
  const w = warmupOf(row);
  const limit = effectiveDailyLimit(m.dailyLimit, w, now);
  if (!w) return { label: 'No warm-up', limit };
  const day = warmupDay(w, now) ?? 0;
  const left = warmupDaysLeft(w, now, m.dailyLimit) ?? 0;
  if (day < 0) return { label: `Starts in ${-day} d`, limit };
  if (left === 0) return { label: 'Warmed up', limit };
  return { label: `Day ${day + 1} · ${left} d to go`, limit };
}

/** Every table of a tab, for the page and the CSV export. */
export function tablesFor(tab: TabKey, d: TabDataMap[TabKey], p: ReportParams, names: Names, group: boolean, biz: string): TableData[] {
  const bizCol: Col[] = group ? [{ key: 'biz', label: 'Business', type: 'biz' }] : [];
  switch (tab) {
    case 'performance': {
      const x = d as PerformanceData;
      return [{
        id: 'trend', title: `By ${x.unit}`, sub: 'Emails sent in each period and what happened to them',
        cols: [{ key: 'period', label: x.unit === 'day' ? 'Day' : x.unit === 'week' ? 'Week of' : 'Month', type: 'text' }, C.sent, C.delivered, C.gcr,
          ...(x.open.on ? [C.gor] : []), C.rr, C.br, C.ur, C.cr, C.bot],
        rows: fillSeries(x.trend, p.range, x.unit).map((t) => ({ period: t.key, ...metricCells(t), _sub: bucketLabel(t.key, x.unit) })),
        sort: { key: 'period', dir: 'asc' },
      }];
    }
    case 'campaigns': {
      const x = d as CampaignsData;
      const ab = x.rows.flatMap((c) => c.variants.map((v) => ({
        campaign: c.label, ...(group ? { biz: bizCell(names, c.orgId) } : {}), variant: String.fromCharCode(65 + v.variant), subject: v.subject,
        sent: v.sent, delivered: v.delivered, gcr: rate(v.genuineClicks, v.delivered), rr: rate(v.replies, v.delivered), winner: v.winner ? 'Winner' : '',
      } as Row)));
      return [
        {
          id: 'campaigns', title: 'Campaign comparison', sub: 'Every campaign with emails sent in this period',
          cols: [{ key: 'name', label: 'Campaign', type: 'text' }, ...bizCol, { key: 'status', label: 'Status', type: 'text' }, C.sent, C.delivered, C.gcr, C.rr,
            C.br, C.ur, C.cr, C.leads, C.bot],
          rows: x.rows.map((c) => ({
            name: c.label, status: c.status, ...(group ? { biz: bizCell(names, c.orgId) } : {}), ...metricCells(c),
            ...(c.key !== 'none' && c.orgId ? { _href: `/b/${names.get(c.orgId)?.slug ?? biz}/campaigns/${c.key}` } : {}),
          })),
          sort: { key: 'sent', dir: 'desc' }, empty: 'No campaign emails were sent in this period.',
        },
        {
          id: 'ab-tests', title: 'A/B subject tests', sub: 'Subject-line variants of campaigns in this period',
          cols: [{ key: 'campaign', label: 'Campaign', type: 'text' }, ...bizCol, { key: 'variant', label: 'Variant', type: 'text' },
            { key: 'subject', label: 'Subject', type: 'text' }, C.sent, C.delivered, C.gcr, C.rr, { key: 'winner', label: 'Result', type: 'text' }],
          rows: ab, sort: { key: 'campaign', dir: 'asc' }, empty: 'No A/B subject tests ran in this period.',
        },
      ];
    }
    case 'funnel': {
      const x = d as FunnelData;
      const steps = funnelSteps(x.cur), prevSteps = x.prev ? funnelSteps(x.prev) : null;
      return [{
        id: 'funnel', title: 'Funnel', sub: 'Recipients of the emails sent in this period',
        cols: [{ key: 'stage', label: 'Stage', type: 'text' }, { key: 'n', label: 'Recipients', type: 'int' },
          { key: 'ofDelivered', label: '% of delivered', type: 'pct' }, { key: 'step', label: 'From previous stage', type: 'pct' },
          ...(prevSteps ? [{ key: 'prev', label: 'Previous period', type: 'int' } as Col, { key: 'chg', label: 'Change (% of delivered)', type: 'pts', good: 'up' } as Col] : [])],
        rows: steps.map((s, i) => ({
          stage: s.label, n: s.n, ofDelivered: rate(s.n, steps[0]!.n), step: i === 0 ? null : rate(s.n, steps[i - 1]!.n),
          ...(prevSteps ? { prev: prevSteps[i]!.n, chg: ptsDelta(rate(s.n, steps[0]!.n), rate(prevSteps[i]!.n, prevSteps[0]!.n)) } : {}),
        })),
      }];
    }
    case 'leads': {
      const x = d as LeadsData;
      const totalSrc = x.cur.bySource.reduce((s, r) => s + r.n, 0);
      return [
        {
          id: 'owners', title: 'Owner leaderboard', sub: 'Leads assigned in this period; response = assignment to first status change',
          cols: [{ key: 'owner', label: 'Owner', type: 'text' }, ...bizCol, { key: 'assigned', label: 'Assigned', type: 'int' },
            { key: 'contacted', label: 'Contacted', type: 'int' }, { key: 'contactRate', label: 'Contact rate', type: 'pct', good: 'up' },
            { key: 'qualified', label: 'Qualified', type: 'int' }, { key: 'won', label: 'Won', type: 'int', strong: true },
            { key: 'winRate', label: 'Win rate', type: 'pct', good: 'up' }, { key: 'resp', label: 'Median response', type: 'hours' },
            { key: 'open', label: 'Open now', type: 'int' }],
          rows: x.cur.owners.map((o) => ({
            owner: o.active ? o.name : `${o.name} (inactive)`, ...(group ? { biz: bizCell(names, o.orgId) } : {}), assigned: o.assigned, contacted: o.contacted,
            contactRate: rate(o.contacted, o.assigned), qualified: o.qualified, won: o.won, winRate: rate(o.won, o.assigned),
            resp: o.medianResponseHours, open: o.open,
          })),
          sort: { key: 'won', dir: 'desc' }, empty: 'No lead owners yet. Add them on the Leads → Setup page.',
        },
        {
          id: 'sources', title: 'Leads by source', cols: [{ key: 'source', label: 'Source', type: 'text' }, { key: 'n', label: 'Leads', type: 'int' }, { key: 'share', label: 'Share', type: 'pct' }],
          rows: x.cur.bySource.map((s) => ({ source: sourceLabel(s.source), n: s.n, share: rate(s.n, totalSrc) })), sort: { key: 'n', dir: 'desc' },
          empty: 'No new leads in this period.',
        },
        {
          id: 'statuses', title: 'Leads by status', sub: 'Leads created in this period, by their status now',
          cols: [{ key: 'status', label: 'Status', type: 'text' }, { key: 'n', label: 'Leads', type: 'int' }],
          rows: ['engaged', 'new', 'contacted', 'qualified', 'won', 'lost'].map((s) => ({ status: statusLabel(s), n: x.cur.byStatus.find((b) => b.status === s)?.n ?? 0 })),
        },
        {
          id: 'aging', title: 'Open lead aging', sub: 'Open leads now, by days since assignment',
          cols: [{ key: 'age', label: 'Age', type: 'text' }, { key: 'new', label: 'New', type: 'int' }, { key: 'contacted', label: 'Contacted', type: 'int' },
            { key: 'qualified', label: 'Qualified', type: 'int' }, { key: 'total', label: 'Total', type: 'int' }],
          rows: x.cur.aging.map((a) => ({ age: a.bucket, new: a.new, contacted: a.contacted, qualified: a.qualified, total: a.new + a.contacted + a.qualified })),
        },
      ];
    }
    case 'audience': {
      const x = d as AudienceData;
      const seg = (rows: AggRow[], label: string, id: string, title: string, sub: string): TableData => ({
        id, title, sub,
        cols: [{ key: 'label', label, type: 'text' }, C.sent, C.delivered, C.gcr, C.rr, C.ur, C.br, C.leads],
        rows: rows.map((t) => ({ label: t.label, ...metricCells(t) })), sort: { key: 'sent', dir: 'desc' }, empty: 'No emails were sent in this period.',
      });
      return [
        ...(x.split ? [seg(x.split, 'Segment', 'segment', `“${p.seg}” vs everyone else`, 'Emails sent in this period')] : []),
        seg(x.tags, 'Tag', 'tags', 'Engagement by contact tag', 'A contact with several tags counts in each'),
        seg(x.zones, 'Time zone', 'timezones', 'Engagement by recipient time zone', 'Contact time zone, else the business default'),
        {
          id: 'growth', title: 'Contact growth', cols: [{ key: 'period', label: 'Period', type: 'text' }, { key: 'added', label: 'Contacts added', type: 'int' }, { key: 'uns', label: 'Unsubscribes', type: 'int', good: 'down' }],
          rows: bucketKeys(p.range, x.unit).map((k) => { const g = x.cur.growth.find((y) => y.key === k); return { period: k, added: g?.added ?? 0, uns: g?.unsubscribes ?? 0, _sub: bucketLabel(k, x.unit) }; }),
          sort: { key: 'period', dir: 'asc' },
        },
        {
          id: 'contact-status', title: 'Contacts by status (now)', cols: [{ key: 'status', label: 'Status', type: 'text' }, { key: 'n', label: 'Contacts', type: 'int' }],
          rows: x.cur.byStatus.map((s) => ({ status: s.status[0]!.toUpperCase() + s.status.slice(1), n: s.n })), sort: { key: 'n', dir: 'desc' },
        },
      ];
    }
    case 'sendtime': {
      const x = d as SendTimeData;
      return [{
        id: 'send-time', title: 'Genuine engagement by local weekday and hour',
        cols: [{ key: 'dow', label: 'Weekday', type: 'text' }, { key: 'hour', label: 'Hour (local)', type: 'text' },
          { key: 'clicks', label: 'Genuine clicks', type: 'int' }, { key: 'replies', label: 'Replies', type: 'int' }, { key: 'total', label: 'Total', type: 'int', strong: true }],
        rows: x.cells.map((c) => ({ dow: DOW[c.dow - 1] ?? String(c.dow), hour: `${String(c.hour).padStart(2, '0')}:00`, clicks: c.clicks, replies: c.replies, total: c.clicks + c.replies })),
        sort: { key: 'total', dir: 'desc' }, empty: 'No genuine clicks or replies in this period.',
      }];
    }
    case 'mailboxes': {
      const x = d as MailboxData;
      return [{
        id: 'mailboxes', title: 'Mailboxes', sub: 'Emails sent from each mailbox in this period',
        cols: [{ key: 'address', label: 'Mailbox', type: 'text' }, ...bizCol, { key: 'status', label: 'Status', type: 'text' },
          { key: 'warmup', label: 'Warm-up', type: 'text' }, { key: 'limit', label: 'Daily limit today', type: 'int' }, C.sent, C.delivered,
          C.br, { key: 'hard', label: 'Hard bounces', type: 'int' }, C.cr, C.ur, C.gcr, C.rr],
        rows: x.rows.map((m) => {
          const w = warmupStage(m);
          return {
            address: m.address, ...(group ? { biz: bizCell(names, m.orgId) } : {}), status: m.status === 'paused' && m.pausedReason ? 'Paused (auto)' : m.status[0]!.toUpperCase() + m.status.slice(1),
            warmup: w.label, limit: w.limit, ...metricCells(m), hard: m.hardBounces,
          };
        }),
        sort: { key: 'sent', dir: 'desc' }, empty: 'No mailboxes yet.',
      }];
    }
    case 'workflows': {
      const x = d as WorkflowData;
      return [{
        id: 'workflows', title: 'Prebuilt workflow rules', sub: 'People enrolled in this period, and the follow-ups sent in this period',
        cols: [{ key: 'name', label: 'Rule', type: 'text' }, ...bizCol, { key: 'state', label: 'State', type: 'text' },
          { key: 'enrolled', label: 'Enrolled', type: 'int' }, { key: 'fu', label: 'Follow-ups sent', type: 'int', strong: true },
          { key: 'delivered', label: 'Delivered', type: 'int' }, C.gcr, { key: 'replies', label: 'Replies', type: 'int' }, C.rr,
          { key: 'stopped', label: 'Stopped early', type: 'int', tip: 'Cancelled because the person replied, a person took over, or they opted out' },
          { key: 'skipped', label: 'Not needed', type: 'int', tip: 'The person engaged before the follow-up was due' },
          { key: 'uns', label: 'Unsubscribes', type: 'int', good: 'down' }],
        rows: x.rows.map((w) => ({
          name: w.name, ...(group ? { biz: bizCell(names, w.orgId) } : {}), state: w.active ? 'On' : 'Off', enrolled: w.enrolled, fu: w.followups, delivered: w.delivered,
          gcr: rate(w.genuineClicks, w.delivered), replies: w.replies, rr: rate(w.replies, w.delivered), stopped: w.cancelled, skipped: w.skipped, uns: w.unsubscribes,
          _href: `/b/${names.get(w.orgId)?.slug ?? biz}/workflows`,
        })),
        sort: { key: 'fu', dir: 'desc' }, empty: 'No workflow activity in this period.',
      }];
    }
    case 'businesses': {
      const x = d as BusinessData;
      return [{
        id: 'businesses', title: 'Cross-business comparison', sub: 'Emails sent in this period; trend is genuine clicks per ' + x.unit,
        cols: [{ key: 'biz', label: 'Business', type: 'biz' }, { key: 'contacts', label: 'Contacts', type: 'int' }, C.sent, C.delivered, C.gcr,
          ...(x.prev ? [{ key: 'gcrD', label: 'vs previous', type: 'pts', good: 'up' } as Col] : []), C.rr,
          ...(x.prev ? [{ key: 'rrD', label: 'vs previous', type: 'pts', good: 'up' } as Col] : []), C.br, C.cr, C.ur,
          { key: 'newLeads', label: 'New leads', type: 'int' }, { key: 'won', label: 'Won', type: 'int' }, C.bot,
          { key: 'spark', label: 'Genuine clicks', type: 'spark' }],
        rows: x.rows.map((b) => {
          const pr = x.prev?.find((y) => y.key === b.key);
          const m = metricCells(b);
          return {
            biz: { name: b.label, color: b.color ?? '#888' }, contacts: b.contacts, ...m, newLeads: b.newLeads, won: b.won,
            ...(x.prev ? {
              gcrD: ptsDelta(m.gcr as number | null, pr ? rate(pr.genuineClicks, pr.delivered) : null),
              rrD: ptsDelta(m.rr as number | null, pr ? rate(pr.replies, pr.delivered) : null),
            } : {}),
            spark: x.keys.map((k) => b.spark[k]?.genuine ?? 0),
            _href: `/b/${names.get(b.key)?.slug ?? biz}/reports${reportQueryLite(p)}`,
          };
        }),
        sort: { key: 'sent', dir: 'desc' },
      }];
    }
  }
}

const reportQueryLite = (p: ReportParams) => {
  const q = new URLSearchParams();
  if (p.range.preset !== '30d') q.set('range', p.range.preset);
  if (p.range.preset === 'custom') { q.set('from', p.range.from); q.set('to', p.range.to); }
  const s = q.toString();
  return s ? `?${s}` : '';
};

export function funnelSteps(f: FunnelData['cur']) {
  return [
    { key: 'delivered', label: 'Delivered', n: f.delivered },
    { key: 'clicked', label: 'Genuine click', n: f.clicked },
    { key: 'replied', label: 'Replied', n: f.replied },
    { key: 'lead', label: 'Became a lead', n: f.lead },
    { key: 'qualified', label: 'Qualified', n: f.qualified },
    { key: 'won', label: 'Won', n: f.won },
  ];
}

// ───────────────────────── saved / custom reports ─────────────────────────

/** Table for a saved report: one row per dimension value, one column per chosen metric (+ change columns). */
export function customTable(c: ReportConfig, data: Awaited<ReturnType<typeof loadCustomReport>>, r: DateRange): TableData {
  const time = isTimeDimension(c.dimension);
  const rows = time ? fillSeries(data.rows, r, c.dimension as TimeUnit) : data.rows;
  const cols: Col[] = [{ key: 'dim', label: DIMENSION_LABEL[c.dimension], type: c.dimension === 'business' ? 'biz' : 'text' }];
  for (const k of c.metrics) {
    const def = METRICS[k] as MetricDef;
    cols.push({ key: k, label: def.label, type: def.kind === 'rate' ? 'pct' : 'int', good: def.polarity === 'neutral' ? undefined : def.polarity, muted: k === 'botClicks', strong: k === 'genuineClickRate' || k === 'replyRate', tip: def.help });
    if (data.prevRows && def.kind === 'rate') cols.push({ key: `${k}__d`, label: 'vs previous', type: 'pts', good: def.polarity === 'neutral' ? undefined : def.polarity });
  }
  return {
    id: 'report', title: `By ${DIMENSION_LABEL[c.dimension].toLowerCase()}`,
    cols,
    rows: rows.map((x) => {
      const prev = data.prevRows?.find((y) => y.key === x.key);
      const row: Row = { dim: c.dimension === 'business' ? { name: x.label, color: x.color ?? '#888' } : time ? x.key : x.label };
      if (time) row._sub = bucketLabel(x.key, c.dimension as TimeUnit);
      for (const k of c.metrics) {
        row[k] = metricValue(k, x);
        if (data.prevRows && (METRICS[k] as MetricDef).kind === 'rate') row[`${k}__d`] = ptsDelta(metricValue(k, x), prev ? metricValue(k, prev) : null);
      }
      return row;
    }),
    sort: time ? { key: 'dim', dir: 'asc' } : { key: c.metrics.includes('sent') ? 'sent' : c.metrics[0]!, dir: 'desc' },
    empty: 'No emails were sent in this period with these filters.',
  };
}

/** Human description of the filters of a report. */
export function describeFilters(f: ReportFilters, opts: { campaigns: { id: string; name: string }[]; mailboxes: { id: string; address: string }[]; owners: { id: string; name: string }[] }, names: Names): string[] {
  const out: string[] = [];
  if (f.orgId) out.push(`Business: ${names.get(f.orgId)?.name ?? 'unknown'}`);
  if (f.campaignId) out.push(`Campaign: ${opts.campaigns.find((c) => c.id === f.campaignId)?.name ?? 'unknown'}`);
  if (f.mailboxId) out.push(`Mailbox: ${opts.mailboxes.find((c) => c.id === f.mailboxId)?.address ?? 'unknown'}`);
  if (f.tag) out.push(`Tag: ${f.tag}`);
  if (f.ownerId) out.push(`Owner: ${opts.owners.find((c) => c.id === f.ownerId)?.name ?? 'unknown'}`);
  return out;
}

export function namesOf(actor: Actor): Names {
  const m = new Map(actor.directory.map((b) => [b.id, { name: b.name, color: b.color, slug: b.slug }]));
  return { get: (id: string) => m.get(id) };
}
