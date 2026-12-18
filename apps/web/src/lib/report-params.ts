import { DEFAULT_REPORT, parseReportConfig, resolveRange, TAG_RE, type ReportConfig, type ReportFilters, type ResolvedRange } from '@signal/db/reports';

/**
 * Report URL parameters (pure, no server imports, unit tested). Everything a report page shows is
 * driven by the query string, so a report link can be shared, bookmarked and printed as is.
 *
 *   tab      which report (see TABS)
 *   range    preset (7d, 30d, 90d, mtd, qtd, ytd, 12m, custom); from/to for custom (YYYY-MM-DD)
 *   cmp      '0' turns the previous-period comparison off
 *   org, campaign, mailbox, tag, owner   filters (ids are validated; anything else is ignored)
 *   seg      Audience tab: a tag to compare with everyone else
 */
export const TABS = [
  { key: 'performance', label: 'Email performance' },
  { key: 'campaigns', label: 'Campaigns' },
  { key: 'funnel', label: 'Funnel' },
  { key: 'leads', label: 'Leads & owners' },
  { key: 'audience', label: 'Audience' },
  { key: 'sendtime', label: 'Best send time' },
  { key: 'mailboxes', label: 'Mailboxes' },
  { key: 'workflows', label: 'Workflow rules' },
  { key: 'businesses', label: 'Businesses' },
] as const;
export type TabKey = (typeof TABS)[number]['key'];
export const isTab = (t: unknown): t is TabKey => TABS.some((x) => x.key === t);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export type SearchParams = Record<string, string | string[] | undefined>;

export interface ReportParams {
  tab: TabKey;
  range: ResolvedRange;
  compare: boolean;
  filters: ReportFilters;
  /** Audience: tag compared with everyone else. */
  seg: string | null;
}

const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);
const uuid = (v: string | string[] | undefined) => { const s = one(v); return s && UUID.test(s) ? s.toLowerCase() : undefined; };
const tag = (v: string | string[] | undefined) => { const s = one(v)?.trim(); return s && TAG_RE.test(s) ? s : undefined; };

export function parseReportParams(sp: SearchParams, now = new Date()): ReportParams {
  const t = one(sp.tab);
  const filters: ReportFilters = {};
  const org = uuid(sp.org), campaign = uuid(sp.campaign), mailbox = uuid(sp.mailbox), owner = uuid(sp.owner), tg = tag(sp.tag);
  if (org) filters.orgId = org;
  if (campaign) filters.campaignId = campaign;
  if (mailbox) filters.mailboxId = mailbox;
  if (owner) filters.ownerId = owner;
  if (tg) filters.tag = tg;
  return {
    tab: isTab(t) ? t : 'performance',
    range: resolveRange(one(sp.range), one(sp.from), one(sp.to), now),
    compare: one(sp.cmp) !== '0',
    filters,
    seg: tag(sp.seg) ?? null,
  };
}

/** Query string for the same report with some parameters changed (null removes one). */
export function reportQuery(p: ReportParams, patch: Record<string, string | null | undefined> = {}): string {
  const q = new URLSearchParams();
  const base: Record<string, string | undefined> = {
    tab: p.tab === 'performance' ? undefined : p.tab,
    range: p.range.preset === '30d' ? undefined : p.range.preset,
    from: p.range.preset === 'custom' ? p.range.from : undefined,
    to: p.range.preset === 'custom' ? p.range.to : undefined,
    cmp: p.compare ? undefined : '0',
    org: p.filters.orgId, campaign: p.filters.campaignId, mailbox: p.filters.mailboxId, tag: p.filters.tag, owner: p.filters.ownerId,
    seg: p.seg ?? undefined,
  };
  for (const [k, v] of Object.entries({ ...base, ...patch })) if (v != null && v !== '') q.set(k, v);
  const s = q.toString();
  return s ? `?${s}` : '';
}

export const hasFilters = (f: ReportFilters) => !!(f.orgId || f.campaignId || f.mailboxId || f.tag || f.ownerId);

/**
 * Custom report builder fields (GET for preview, POST for save): m (repeated metric keys), dim,
 * range/from/to, cmp, org/campaign/mailbox/tag/owner, name, desc.
 */
export function parseBuilder(sp: SearchParams | FormData): { config: ReportConfig | null; name: string; description: string; touched: boolean } {
  const all = (k: string): string[] => (sp instanceof FormData ? sp.getAll(k).map(String)
    : Array.isArray(sp[k]) ? (sp[k] as string[]) : sp[k] != null ? [String(sp[k])] : []);
  const get = (k: string) => all(k)[0];
  const touched = get('dim') != null;
  const preset = get('range') ?? '30d';
  const config = parseReportConfig({
    metrics: all('m'),
    dimension: get('dim') ?? DEFAULT_REPORT.dimension,
    range: { preset, from: get('from'), to: get('to') },
    compare: get('cmp') !== '0' && (get('cmp') === '1' || !touched),
    filters: { orgId: get('org') || undefined, campaignId: get('campaign') || undefined, mailboxId: get('mailbox') || undefined, tag: get('tag') || undefined, ownerId: get('owner') || undefined },
  });
  return { config, name: (get('name') ?? '').trim().slice(0, 120), description: (get('desc') ?? '').trim().slice(0, 500), touched };
}

/** Query string that reproduces a report definition in the builder (for "Edit" and "Build from this view"). */
export function builderQuery(c: ReportConfig, extra: Record<string, string> = {}): string {
  const q = new URLSearchParams();
  for (const m of c.metrics) q.append('m', m);
  q.set('dim', c.dimension);
  q.set('range', c.range.preset);
  if (c.range.preset === 'custom' && c.range.from && c.range.to) { q.set('from', c.range.from); q.set('to', c.range.to); }
  q.set('cmp', c.compare ? '1' : '0');
  const f = c.filters;
  if (f.orgId) q.set('org', f.orgId);
  if (f.campaignId) q.set('campaign', f.campaignId);
  if (f.mailboxId) q.set('mailbox', f.mailboxId);
  if (f.tag) q.set('tag', f.tag);
  if (f.ownerId) q.set('owner', f.ownerId);
  for (const [k, v] of Object.entries(extra)) q.set(k, v);
  return `?${q.toString()}`;
}
