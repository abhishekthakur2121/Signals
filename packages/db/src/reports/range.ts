/**
 * Report date ranges. Pure functions (no database), shared by the web app, the worker and tests.
 *
 * A range is a pair of inclusive UTC calendar days (YYYY-MM-DD). Queries turn it into the half-open
 * interval [from 00:00 UTC, to + 1 day 00:00 UTC). The previous period has the same number of days
 * and ends the day before `from`, so deltas always compare like with like.
 */
export const RANGE_PRESETS = ['7d', '30d', '90d', 'mtd', 'qtd', 'ytd', '12m', 'custom'] as const;
export type RangePreset = (typeof RANGE_PRESETS)[number];

export const PRESET_LABEL: Record<RangePreset, string> = {
  '7d': 'Last 7 days', '30d': 'Last 30 days', '90d': 'Last 90 days', mtd: 'Month to date', qtd: 'Quarter to date',
  ytd: 'Year to date', '12m': 'Last 12 months', custom: 'Custom',
};

export interface DateRange { from: string; to: string }
export interface ResolvedRange extends DateRange { preset: RangePreset; days: number; prev: DateRange; label: string }

/** Longest custom range (about three years): keeps every report query bounded. */
export const MAX_RANGE_DAYS = 1100;
const DAY = 86_400_000;
const ISO = /^(\d{4})-(\d{2})-(\d{2})$/;

export const isoDay = (d: Date) => d.toISOString().slice(0, 10);

/** Parses YYYY-MM-DD strictly (rejects 2026-02-31). */
export function parseDay(s: unknown): Date | null {
  if (typeof s !== 'string') return null;
  const m = ISO.exec(s);
  if (!m) return null;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return isoDay(d) === s ? d : null;
}

export const addDays = (day: string, n: number) => isoDay(new Date(parseDay(day)!.getTime() + n * DAY));
export const daysBetween = (from: string, to: string) => Math.round((parseDay(to)!.getTime() - parseDay(from)!.getTime()) / DAY) + 1;

export function previousPeriod(r: DateRange): DateRange {
  const n = daysBetween(r.from, r.to);
  return { from: addDays(r.from, -n), to: addDays(r.from, -1) };
}

/**
 * Resolves a preset (or a custom from/to) against today. Invalid input falls back to the last 30
 * days; a custom range is clamped to MAX_RANGE_DAYS and may not end after today.
 */
export function resolveRange(preset: unknown, from?: unknown, to?: unknown, now = new Date()): ResolvedRange {
  const today = isoDay(now);
  const t = parseDay(today)!;
  const p = (RANGE_PRESETS as readonly string[]).includes(String(preset)) ? (preset as RangePreset) : '30d';
  let r: DateRange;
  switch (p) {
    case '7d': r = { from: addDays(today, -6), to: today }; break;
    case '90d': r = { from: addDays(today, -89), to: today }; break;
    case 'mtd': r = { from: isoDay(new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), 1))), to: today }; break;
    case 'qtd': r = { from: isoDay(new Date(Date.UTC(t.getUTCFullYear(), Math.floor(t.getUTCMonth() / 3) * 3, 1))), to: today }; break;
    case 'ytd': r = { from: `${t.getUTCFullYear()}-01-01`, to: today }; break;
    case '12m': r = { from: addDays(isoDay(new Date(Date.UTC(t.getUTCFullYear() - 1, t.getUTCMonth(), t.getUTCDate()))), 1), to: today }; break;
    case 'custom': {
      const f = parseDay(from), e = parseDay(to);
      if (!f || !e) return resolveRange('30d', undefined, undefined, now);
      let a = isoDay(f), b = isoDay(e);
      if (a > b) [a, b] = [b, a];
      if (b > today) b = today;
      if (a > b) a = b;
      if (daysBetween(a, b) > MAX_RANGE_DAYS) a = addDays(b, -(MAX_RANGE_DAYS - 1));
      r = { from: a, to: b };
      break;
    }
    default: r = { from: addDays(today, -29), to: today };
  }
  const days = daysBetween(r.from, r.to);
  return { ...r, preset: p, days, prev: previousPeriod(r), label: p === 'custom' ? `${fmtDay(r.from)} – ${fmtDay(r.to)}` : PRESET_LABEL[p] };
}

export function fmtDay(day: string, withYear = true): string {
  const d = parseDay(day);
  if (!d) return day;
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', ...(withYear ? { year: 'numeric' } : {}), timeZone: 'UTC' });
}

export type TimeUnit = 'day' | 'week' | 'month';

/** Trend granularity that gives a readable number of points. */
export function bucketUnit(days: number): TimeUnit {
  return days <= 45 ? 'day' : days <= 200 ? 'week' : 'month';
}

/** Start of the bucket holding `day` (weeks start on Monday, like Postgres date_trunc('week')). */
export function bucketStart(day: string, unit: TimeUnit): string {
  const d = parseDay(day)!;
  if (unit === 'day') return day;
  if (unit === 'month') return isoDay(new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)));
  const dow = (d.getUTCDay() + 6) % 7;
  return addDays(day, -dow);
}

/** Every bucket start from the bucket holding `from` to the one holding `to`. */
export function bucketKeys(r: DateRange, unit: TimeUnit): string[] {
  const out: string[] = [];
  let k = bucketStart(r.from, unit);
  const end = bucketStart(r.to, unit);
  for (let i = 0; k <= end && i < 2000; i++) {
    out.push(k);
    if (unit === 'day') k = addDays(k, 1);
    else if (unit === 'week') k = addDays(k, 7);
    else { const d = parseDay(k)!; k = isoDay(new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1))); }
  }
  return out;
}

export function bucketLabel(key: string, unit: TimeUnit): string {
  const d = parseDay(key);
  if (!d) return key;
  if (unit === 'month') return d.toLocaleDateString('en-GB', { month: 'short', year: '2-digit', timeZone: 'UTC' });
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
}
