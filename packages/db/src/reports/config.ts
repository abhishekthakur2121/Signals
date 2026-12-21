import { RANGE_PRESETS, parseDay, type RangePreset } from './range';

/**
 * The metric catalogue and the saved-report definition. Pure (no database).
 *
 * Every email metric is computed over a COHORT: the emails sent (handed to the mail server) in the
 * date range, and what happened to them afterwards. Engagement counts only GENUINE activity, i.e.
 * events classified 'likely_human' by the current ruleset. Bot and scanner clicks never count as
 * engagement; they are reported separately as "filtered out".
 */

/** Raw counters returned by the aggregate query for one row (a dimension value, or the total). */
export interface MetricCounts {
  sent: number;
  delivered: number;
  bounces: number;
  hardBounces: number;
  /** Emails with at least one genuine (likely human) click. */
  genuineClicks: number;
  /** Genuine click events (a person may click several links). */
  genuineClickEvents: number;
  /** Delivered emails of businesses with open tracking switched on (denominator of the open rate). */
  deliveredOpenTracked: number;
  /** Emails with a genuine open, only for businesses with open tracking on. */
  genuineOpens: number;
  /** Click events classified known_automated: filtered out, never engagement. */
  botClicks: number;
  /** Click events without enough evidence (uncertain/unknown/unclassified): not counted as genuine. */
  uncertainClicks: number;
  replies: number;
  unsubscribes: number;
  complaints: number;
  /** Distinct recipients in the cohort who became a lead (past "engaged"). */
  leads: number;
  qualified: number;
  won: number;
}

export const ZERO_COUNTS: MetricCounts = {
  sent: 0, delivered: 0, bounces: 0, hardBounces: 0, genuineClicks: 0, genuineClickEvents: 0, deliveredOpenTracked: 0,
  genuineOpens: 0, botClicks: 0, uncertainClicks: 0, replies: 0, unsubscribes: 0, complaints: 0, leads: 0, qualified: 0, won: 0,
};

export type MetricKind = 'count' | 'rate';
/** Which direction is good, for colouring deltas. */
export type Polarity = 'up' | 'down' | 'neutral';

export interface MetricDef {
  label: string;
  kind: MetricKind;
  polarity: Polarity;
  /** Value from the counters. Rates are fractions (0..1), or null when the denominator is 0. */
  value: (c: MetricCounts) => number | null;
  help: string;
}

const rate = (n: number, d: number) => (d > 0 ? n / d : null);

export const METRICS = {
  sent: { label: 'Sent', kind: 'count', polarity: 'neutral', value: (c) => c.sent, help: 'Emails handed to the mail server in the period (blocked and queued emails excluded).' },
  delivered: { label: 'Delivered', kind: 'count', polarity: 'up', value: (c) => c.delivered, help: 'Accepted by the receiving server. Not a measure of inbox placement.' },
  deliveryRate: { label: 'Delivery rate', kind: 'rate', polarity: 'up', value: (c) => rate(c.delivered, c.sent), help: 'Delivered ÷ sent.' },
  genuineClicks: { label: 'Genuine clickers', kind: 'count', polarity: 'up', value: (c) => c.genuineClicks, help: 'Emails with at least one click classed likely human. Scanner and bot clicks are excluded.' },
  genuineClickRate: { label: 'Genuine click rate', kind: 'rate', polarity: 'up', value: (c) => rate(c.genuineClicks, c.delivered), help: 'Emails with a genuine click ÷ delivered.' },
  genuineOpenRate: { label: 'Genuine open rate', kind: 'rate', polarity: 'up', value: (c) => rate(c.genuineOpens, c.deliveredOpenTracked), help: 'Emails with an open classed likely human ÷ delivered, only for businesses with open tracking on. Apple Mail Privacy Protection prefetches are excluded.' },
  replies: { label: 'Replies', kind: 'count', polarity: 'up', value: (c) => c.replies, help: 'Emails that got a human reply (auto-replies excluded).' },
  replyRate: { label: 'Reply rate', kind: 'rate', polarity: 'up', value: (c) => rate(c.replies, c.delivered), help: 'Emails with a reply ÷ delivered.' },
  bounces: { label: 'Bounces', kind: 'count', polarity: 'down', value: (c) => c.bounces, help: 'Hard and soft bounces.' },
  bounceRate: { label: 'Bounce rate', kind: 'rate', polarity: 'down', value: (c) => rate(c.bounces, c.sent), help: 'Bounced ÷ sent.' },
  complaints: { label: 'Complaints', kind: 'count', polarity: 'down', value: (c) => c.complaints, help: 'Spam complaints from feedback loops.' },
  complaintRate: { label: 'Complaint rate', kind: 'rate', polarity: 'down', value: (c) => rate(c.complaints, c.delivered), help: 'Complaints ÷ delivered. Keep under 0.1%; 0.3% is the hard limit.' },
  unsubscribes: { label: 'Unsubscribes', kind: 'count', polarity: 'down', value: (c) => c.unsubscribes, help: 'Unsubscribes from these emails.' },
  unsubscribeRate: { label: 'Unsubscribe rate', kind: 'rate', polarity: 'down', value: (c) => rate(c.unsubscribes, c.delivered), help: 'Unsubscribes ÷ delivered.' },
  botClicks: { label: 'Bot clicks filtered out', kind: 'count', polarity: 'neutral', value: (c) => c.botClicks, help: 'Clicks from email security scanners, link checkers and headless browsers. Never counted as engagement.' },
  leads: { label: 'Leads', kind: 'count', polarity: 'up', value: (c) => c.leads, help: 'Recipients who became a lead (New or later).' },
  won: { label: 'Won', kind: 'count', polarity: 'up', value: (c) => c.won, help: 'Recipients whose lead is marked Won.' },
} as const satisfies Record<string, MetricDef>;

export type MetricKey = keyof typeof METRICS;
export const METRIC_KEYS = Object.keys(METRICS) as MetricKey[];
export const metricValue = (k: MetricKey, c: MetricCounts): number | null => (METRICS[k] as MetricDef).value(c);

export const DIMENSIONS = ['day', 'week', 'month', 'campaign', 'mailbox', 'tag', 'owner', 'business', 'timezone'] as const;
export type Dimension = (typeof DIMENSIONS)[number];
export const DIMENSION_LABEL: Record<Dimension, string> = {
  day: 'Day', week: 'Week', month: 'Month', campaign: 'Campaign', mailbox: 'Mailbox', tag: 'Contact tag',
  owner: 'Lead owner', business: 'Business', timezone: 'Recipient time zone',
};
export const isTimeDimension = (d: string): d is 'day' | 'week' | 'month' => d === 'day' || d === 'week' || d === 'month';

export interface ReportFilters {
  /** Group reports only: one business. */
  orgId?: string;
  campaignId?: string;
  mailboxId?: string;
  tag?: string;
  ownerId?: string;
}

export interface ReportConfig {
  metrics: MetricKey[];
  dimension: Dimension;
  range: { preset: RangePreset; from?: string; to?: string };
  compare: boolean;
  filters: ReportFilters;
}

export const DEFAULT_REPORT: ReportConfig = {
  metrics: ['sent', 'delivered', 'genuineClickRate', 'replyRate', 'bounceRate', 'unsubscribeRate'],
  dimension: 'week',
  range: { preset: '30d' },
  compare: true,
  filters: {},
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Tags as stored on contacts (lower-case words, digits, dashes, underscores, spaces, dots). */
export const TAG_RE = /^[\p{L}\p{N} ._-]{1,60}$/u;

/**
 * Validates a report definition from a form or the database. Unknown keys are dropped, invalid
 * values rejected (null), so a stored config can never inject anything into a query.
 */
export function parseReportConfig(input: unknown): ReportConfig | null {
  if (!input || typeof input !== 'object') return null;
  const o = input as Record<string, unknown>;
  const metrics = Array.isArray(o.metrics) ? [...new Set(o.metrics.filter((m): m is MetricKey => typeof m === 'string' && m in METRICS))] : [];
  if (metrics.length === 0 || metrics.length > METRIC_KEYS.length) return null;
  if (typeof o.dimension !== 'string' || !(DIMENSIONS as readonly string[]).includes(o.dimension)) return null;
  const r = (o.range && typeof o.range === 'object' ? o.range : {}) as Record<string, unknown>;
  if (!(RANGE_PRESETS as readonly string[]).includes(String(r.preset))) return null;
  const range: ReportConfig['range'] = { preset: r.preset as RangePreset };
  if (range.preset === 'custom') {
    if (!parseDay(r.from) || !parseDay(r.to)) return null;
    range.from = r.from as string;
    range.to = r.to as string;
  }
  const f = (o.filters && typeof o.filters === 'object' ? o.filters : {}) as Record<string, unknown>;
  const filters: ReportFilters = {};
  for (const k of ['orgId', 'campaignId', 'mailboxId', 'ownerId'] as const) {
    const v = f[k];
    if (v == null || v === '') continue;
    if (typeof v !== 'string' || !UUID.test(v)) return null;
    filters[k] = v.toLowerCase();
  }
  if (f.tag != null && f.tag !== '') {
    if (typeof f.tag !== 'string' || !TAG_RE.test(f.tag.trim())) return null;
    filters.tag = f.tag.trim();
  }
  return { metrics, dimension: o.dimension as Dimension, range, compare: o.compare !== false, filters };
}
