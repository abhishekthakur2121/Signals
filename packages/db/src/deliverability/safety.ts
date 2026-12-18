/**
 * Auto-pause safety thresholds. Pure: the database layer counts, this decides.
 */
export interface SafetySettings {
  timezone: string;
  autoPause: boolean;
  /** No decision before this many accepted emails. */
  minSends: number;
  maxBounceRate: number;
  maxComplaintRate: number;
  maxUnsubscribeRate: number;
  /** Mailbox rates are measured over this many days. */
  rollingDays: number;
  alertEmail: string | null;
}

export const DEFAULT_SAFETY: SafetySettings = {
  timezone: 'Europe/London', autoPause: true, minSends: 50,
  maxBounceRate: 0.05, maxComplaintRate: 0.003, maxUnsubscribeRate: 0.02, rollingDays: 7, alertEmail: null,
};

export interface SendStats {
  /** Emails accepted by the receiving server, plus hard-bounced attempts. */
  sent: number;
  hardBounces: number;
  complaints: number;
  unsubscribes: number;
}

export type SafetyMetric = 'bounce' | 'complaint' | 'unsubscribe';
export interface Breach { metric: SafetyMetric; rate: number; threshold: number; count: number; sent: number }

export const METRIC_LABEL: Record<SafetyMetric, string> = { bounce: 'Hard bounce rate', complaint: 'Spam complaint rate', unsubscribe: 'Unsubscribe rate' };

/** The most serious threshold crossed (complaints, then bounces, then unsubscribes), or null. */
export function evaluateSafety(s: SendStats, t: Pick<SafetySettings, 'minSends' | 'maxBounceRate' | 'maxComplaintRate' | 'maxUnsubscribeRate'>): Breach | null {
  if (s.sent < t.minSends || s.sent <= 0) return null;
  const checks: [SafetyMetric, number, number][] = [
    ['complaint', s.complaints, t.maxComplaintRate],
    ['bounce', s.hardBounces, t.maxBounceRate],
    ['unsubscribe', s.unsubscribes, t.maxUnsubscribeRate],
  ];
  for (const [metric, count, threshold] of checks) {
    const rate = count / s.sent;
    if (rate > threshold) return { metric, rate, threshold, count, sent: s.sent };
  }
  return null;
}

export const fmtRate = (r: number) => `${(r * 100).toFixed(r < 0.01 ? 2 : 1)}%`;

export function describeBreach(b: Breach): string {
  return `${METRIC_LABEL[b.metric]} ${fmtRate(b.rate)} (${b.count} of ${b.sent}) is above the ${fmtRate(b.threshold)} limit`;
}

/** Row from deliverability_settings (or undefined) → settings with defaults. */
export function settingsFromRow(r: Partial<Record<string, unknown>> | null | undefined): SafetySettings {
  if (!r) return { ...DEFAULT_SAFETY };
  const num = (v: unknown, d: number) => (v == null || Number.isNaN(Number(v)) ? d : Number(v));
  return {
    timezone: typeof r.timezone === 'string' ? r.timezone : DEFAULT_SAFETY.timezone,
    autoPause: typeof r.auto_pause === 'boolean' ? r.auto_pause : DEFAULT_SAFETY.autoPause,
    minSends: num(r.min_sends, DEFAULT_SAFETY.minSends),
    maxBounceRate: num(r.max_bounce_rate, DEFAULT_SAFETY.maxBounceRate),
    maxComplaintRate: num(r.max_complaint_rate, DEFAULT_SAFETY.maxComplaintRate),
    maxUnsubscribeRate: num(r.max_unsubscribe_rate, DEFAULT_SAFETY.maxUnsubscribeRate),
    rollingDays: num(r.rolling_days, DEFAULT_SAFETY.rollingDays),
    alertEmail: typeof r.alert_email === 'string' ? r.alert_email : null,
  };
}
