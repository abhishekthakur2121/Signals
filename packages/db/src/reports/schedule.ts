import { sql } from 'drizzle-orm';
import { rowsOf, type Tx } from '../tenant';
import { DIMENSION_LABEL, isTimeDimension, METRICS, metricValue, parseReportConfig, type MetricDef, type MetricKey, type ReportConfig } from './config';
import { zonedTime } from '../deliverability/sendwindow';
import { aggregate, totals } from './metrics';
import { addDays, bucketLabel, fmtDay, isoDay, previousPeriod, type DateRange } from './range';

/**
 * Scheduled report emails. A schedule belongs to one business saved report. The worker calls
 * runDueReportSchedules() for each business every few minutes; for each due schedule it queues one
 * summary email per recipient into notifications (dedupe key = schedule + slot + recipient) and then
 * moves next_run_at to the following slot. Running it twice, or concurrently (FOR UPDATE SKIP
 * LOCKED), never queues a second copy. Emails go out through the normal notification sender, so test
 * mode (capture to the Test inbox, EMAIL_ALLOWLIST) applies.
 */

export type Frequency = 'weekly' | 'monthly';
export interface ScheduleTiming { frequency: Frequency; weekday: number; monthDay: number; hour: number; timezone: string }

/** Is this an IANA time zone name the runtime knows? */
export function validTimezone(tz: string): boolean {
  if (!tz || tz.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

interface Local { y: number; m: number; d: number; h: number; mi: number; s: number; dow: number }

function localParts(tz: string, at: Date): Local {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', weekday: 'short',
  }).formatToParts(at).map((x) => [x.type, x.value]));
  const dow = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(p.weekday!) + 1;
  return { y: +p.year!, m: +p.month!, d: +p.day!, h: +p.hour! % 24, mi: +p.minute!, s: +p.second!, dow };
}

/** The first slot strictly after `after`. */
export function nextRunAt(s: ScheduleTiming, after: Date): Date {
  const tz = validTimezone(s.timezone) ? s.timezone : 'UTC';
  const l = localParts(tz, after);
  if (s.frequency === 'weekly') {
    for (let i = 0; i <= 8; i++) {
      const day = new Date(Date.UTC(l.y, l.m - 1, l.d + i));
      const dow = ((day.getUTCDay() + 6) % 7) + 1;
      if (dow !== s.weekday) continue;
      const at = zonedTime(day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate(), s.hour, 0, tz);
      if (at > after) return at;
    }
  } else {
    for (let i = 0; i <= 2; i++) {
      const first = new Date(Date.UTC(l.y, l.m - 1 + i, 1));
      const at = zonedTime(first.getUTCFullYear(), first.getUTCMonth() + 1, Math.min(s.monthDay, 28), s.hour, 0, tz);
      if (at > after) return at;
    }
  }
  return new Date(after.getTime() + 7 * 86_400_000); // unreachable with valid input
}

/**
 * The period a scheduled email reports on, from the slot's local date: weekly = the 7 full days
 * before the send day; monthly = the previous calendar month.
 */
export function schedulePeriod(s: Pick<ScheduleTiming, 'frequency' | 'timezone'>, slot: Date): DateRange {
  const tz = validTimezone(s.timezone) ? s.timezone : 'UTC';
  const l = localParts(tz, slot);
  const today = isoDay(new Date(Date.UTC(l.y, l.m - 1, l.d)));
  if (s.frequency === 'weekly') return { from: addDays(today, -7), to: addDays(today, -1) };
  return { from: isoDay(new Date(Date.UTC(l.y, l.m - 2, 1))), to: isoDay(new Date(Date.UTC(l.y, l.m - 1, 0))) };
}

export const fmtMetric = (k: MetricKey, v: number | null): string => {
  if (v == null) return '—';
  const def = METRICS[k] as MetricDef;
  return def.kind === 'rate' ? `${(v * 100).toFixed(v > 0 && v < 0.01 ? 2 : 1)}%` : Math.round(v).toLocaleString('en-GB');
};

export function fmtDelta(k: MetricKey, cur: number | null, prev: number | null): string {
  if (cur == null || prev == null) return '';
  const def = METRICS[k] as MetricDef;
  if (def.kind === 'rate') {
    const pts = (cur - prev) * 100;
    if (Math.abs(pts) < 0.05) return 'no change';
    return `${pts > 0 ? '+' : '−'}${Math.abs(pts).toFixed(1)} pts`;
  }
  if (prev === 0) return cur === 0 ? 'no change' : 'new';
  const p = ((cur - prev) / prev) * 100;
  if (Math.abs(p) < 0.5) return 'no change';
  return `${p > 0 ? '+' : '−'}${Math.abs(p).toFixed(0)}%`;
}

/** Plain-text summary email of a saved report for a period, compared with the period before. */
export async function buildReportEmail(tx: Tx, a: {
  orgName: string; reportName: string; config: ReportConfig; period: DateRange; link: string; rs: number;
}): Promise<{ subject: string; body: string }> {
  const { config: c, period, rs } = a;
  const prev = previousPeriod(period);
  const [cur, before] = [await totals(tx, period, c.filters, rs), await totals(tx, prev, c.filters, rs)];
  const lines: string[] = [];
  lines.push(`${a.reportName} · ${a.orgName}`);
  lines.push(`${fmtDay(period.from)} – ${fmtDay(period.to)} (compared with ${fmtDay(prev.from)} – ${fmtDay(prev.to)})`);
  lines.push('');
  const w = Math.max(...c.metrics.map((k) => METRICS[k].label.length));
  for (const k of c.metrics) {
    const v = metricValue(k, cur), p = metricValue(k, before);
    const d = fmtDelta(k, v, p);
    lines.push(`  ${METRICS[k].label.padEnd(w)}  ${fmtMetric(k, v).padStart(9)}${d ? `   (${d})` : ''}`);
  }
  lines.push('');
  lines.push(`Engagement counts genuine activity only. ${cur.botClicks.toLocaleString('en-GB')} bot clicks from email scanners were filtered out.`);
  {
    const rows = (await aggregate(tx, period, c.dimension, c.filters, rs, 50)).filter((r) => r.sent > 0);
    if (rows.length) {
      const top = isTimeDimension(c.dimension) ? rows.sort((x, y) => x.key.localeCompare(y.key)) : rows.slice(0, 10);
      const show = c.metrics.slice(0, 3);
      lines.push('');
      lines.push(`By ${DIMENSION_LABEL[c.dimension].toLowerCase()}${!isTimeDimension(c.dimension) && rows.length > 10 ? ' (top 10 by emails sent)' : ''}:`);
      for (const r of top) {
        const label = isTimeDimension(c.dimension) ? bucketLabel(r.key, c.dimension) : r.label;
        lines.push(`  ${label.slice(0, 40).padEnd(40)}  ${show.map((k) => `${METRICS[k].label}: ${fmtMetric(k, metricValue(k, r))}`).join(' · ')}`);
      }
    }
  }
  lines.push('');
  lines.push(`Open the full report: ${a.link}`);
  lines.push('');
  lines.push('You receive this because a teammate scheduled it in Signal. Ask them, or an admin, to change the schedule.');
  return { subject: `[${a.orgName}] ${a.reportName}: ${fmtDay(period.from, false)} – ${fmtDay(period.to)}`.slice(0, 300), body: lines.join('\n') };
}

export interface ScheduleRunResult { schedules: number; queued: number; skipped: number }

/**
 * Queues the summaries of every due schedule of one business. Must run inside withTenant() scoped
 * to that business (system context). Idempotent; see the file comment.
 */
export async function runDueReportSchedules(tx: Tx, orgId: string, now: Date, opts: { appOrigin: string; rs: number; limit?: number }): Promise<ScheduleRunResult> {
  const due = rowsOf<{
    id: string; report_id: string; frequency: Frequency; weekday: number; month_day: number; hour: number; timezone: string;
    recipients: string[] | string; next_run_at: string | Date; name: string; config: unknown; org_name: string; org_slug: string; group_id: string;
  }>(await tx.execute(sql`
    SELECT s.id, s.report_id, s.frequency, s.weekday, s.month_day, s.hour, s.timezone, s.recipients, s.next_run_at,
           r.name, r.config, o.name AS org_name, o.slug AS org_slug, o.group_id
    FROM report_schedules s
    JOIN saved_reports r ON r.organization_id = s.organization_id AND r.id = s.report_id
    JOIN organizations o ON o.id = s.organization_id
    WHERE s.organization_id = ${orgId} AND s.active AND s.next_run_at <= ${now.toISOString()}::timestamptz
    ORDER BY s.next_run_at
    LIMIT ${opts.limit ?? 20}
    FOR UPDATE OF s SKIP LOCKED`));
  const out: ScheduleRunResult = { schedules: 0, queued: 0, skipped: 0 };
  for (const s of due) {
    out.schedules++;
    const slot = new Date(s.next_run_at);
    const timing: ScheduleTiming = { frequency: s.frequency, weekday: Number(s.weekday), monthDay: Number(s.month_day), hour: Number(s.hour), timezone: s.timezone };
    // Next slot after both the slot and now: a worker that was down for weeks sends one catch-up email, not one per missed slot.
    const next = nextRunAt(timing, new Date(Math.max(slot.getTime(), now.getTime())));
    const config = parseReportConfig(typeof s.config === 'string' ? JSON.parse(s.config) : s.config);
    const ids = (Array.isArray(s.recipients) ? s.recipients : s.recipients.replace(/^\{|\}$/g, '').split(',')).filter(Boolean);
    // Recipients must still be able to open this business (active member, or group admin/analyst).
    const people = ids.length ? rowsOf<{ id: string; email: string }>(await tx.execute(sql`
      SELECT u.id, u.email FROM users u
      WHERE u.id = ANY(${`{${ids.join(',')}}`}::uuid[]) AND u.disabled_at IS NULL AND u.group_id = ${s.group_id}
        AND (u.group_role IS NOT NULL OR EXISTS (SELECT 1 FROM memberships mm WHERE mm.user_id = u.id
             AND mm.organization_id = ${orgId} AND mm.deactivated_at IS NULL))`)) : [];
    const period = schedulePeriod(timing, slot);
    let error: string | null = null;
    if (!config) error = 'The saved report definition is not valid any more. Edit and save the report.';
    else if (people.length === 0) error = 'No recipient can open this business any more.';
    if (config && people.length) {
      const email = await buildReportEmail(tx, {
        orgName: s.org_name, reportName: s.name, config, period, rs: opts.rs,
        link: `${opts.appOrigin.replace(/\/$/, '')}/b/${s.org_slug}/reports/saved/${s.report_id}?range=custom&from=${period.from}&to=${period.to}`,
      });
      for (const p of people) {
        const r = rowsOf(await tx.execute(sql`
          INSERT INTO notifications (organization_id, kind, to_email, subject, text_body, dedupe_key)
          VALUES (${orgId}, 'scheduled_report', ${p.email}, ${email.subject}, ${email.body}, ${`report:${s.id}:${slot.toISOString()}:${p.id}`})
          ON CONFLICT (organization_id, dedupe_key) DO NOTHING RETURNING id`));
        if (r.length) out.queued++; else out.skipped++;
      }
    }
    await tx.execute(sql`
      UPDATE report_schedules SET next_run_at = ${next.toISOString()}::timestamptz, last_run_at = ${now.toISOString()}::timestamptz,
        last_period = ${`${period.from}..${period.to}`}, last_error = ${error}
      WHERE organization_id = ${orgId} AND id = ${s.id}`);
  }
  return out;
}
