import 'server-only';
import { mailboxLimitToday, rowsOf, warmupDay, warmupOf, withTenant, type TenantContext } from '@signal/db';
import { sql } from 'drizzle-orm';
import { db } from './db';

export interface MailboxRow {
  id: string; address: string; displayName: string; provider: string; dailyLimit: number; status: string;
  smtpRef: string | null; lastSentAt: string | null; sentToday: number; domainId: string;
  /** min(daily limit, warm-up ramp) for today. */
  limitToday: number;
  /** 1-based warm-up day, null without warm-up (0 or less = starts later). */
  warmupDay: number | null;
  pausedReason: string | null;
}
export interface DomainRow {
  id: string; domain: string; spf: string; dkim: string; dmarc: string; checkedAt: string | null; mailboxes: MailboxRow[];
}

export async function listDomains(ctx: TenantContext, orgId: string): Promise<DomainRow[]> {
  return withTenant(db(), ctx, async (tx) => {
    const domains = rowsOf<{ id: string; domain: string; spf_status: string; dkim_status: string; dmarc_status: string; dns_checked_at: string | null }>(
      await tx.execute(sql`
        SELECT id, domain, spf_status, dkim_status, dmarc_status, dns_checked_at FROM sending_domains
        WHERE organization_id = ${orgId} ORDER BY domain`));
    // "Sent today" uses the same clock as the daily-limit check in eligibility.ts.
    const boxes = rowsOf<{
      id: string; domain_id: string; address: string; display_name: string; provider: string; daily_limit: number; status: string;
      smtp_ref: string | null; last_sent_at: string | null; sent_today: number; paused_reason: string | null;
      warmup_start_date: string | null; warmup_start_volume: number; warmup_growth_pct: string; warmup_target: number | null;
    }>(await tx.execute(sql`
      SELECT mb.id, mb.domain_id, mb.address, mb.display_name, mb.provider, mb.daily_limit, mb.status, mb.smtp_ref, mb.last_sent_at,
             mb.paused_reason, mb.warmup_start_date::text AS warmup_start_date, mb.warmup_start_volume, mb.warmup_growth_pct, mb.warmup_target,
             (SELECT count(*)::int FROM messages m
              WHERE m.organization_id = mb.organization_id AND m.mailbox_id = mb.id
                AND m.status IN ('dispatching', 'accepted', 'unknown')
                AND COALESCE(m.accepted_at, m.dispatch_started_at, m.created_at) >= date_trunc('day', now())) AS sent_today
      FROM mailboxes mb WHERE mb.organization_id = ${orgId} ORDER BY mb.address`));
    return domains.map((d) => ({
      id: d.id, domain: d.domain, spf: d.spf_status, dkim: d.dkim_status, dmarc: d.dmarc_status, checkedAt: d.dns_checked_at,
      mailboxes: boxes.filter((b) => b.domain_id === d.id).map((b) => ({
        id: b.id, domainId: b.domain_id, address: b.address, displayName: b.display_name, provider: b.provider, dailyLimit: b.daily_limit,
        status: b.status, smtpRef: b.smtp_ref, lastSentAt: b.last_sent_at, sentToday: b.sent_today,
        limitToday: mailboxLimitToday(b), pausedReason: b.paused_reason,
        warmupDay: (() => { const w = warmupOf(b); const d = w ? warmupDay(w, new Date()) : null; return d === null ? null : d + 1; })(),
      })),
    }));
  });
}

/** How mail leaves the system right now, read from the server's environment (never shown: credentials). */
export function emailMode(): { mode: 'capture' | 'smtp'; allowAll: boolean; allowlist: number; smtpDefault: boolean } {
  const mode = process.env.EMAIL_MODE === 'smtp' ? 'smtp' : 'capture';
  const allowlist = (process.env.EMAIL_ALLOWLIST ?? '').split(',').map((s) => s.trim()).filter(Boolean).length;
  return { mode, allowAll: process.env.EMAIL_ALLOW_ALL === '1', allowlist, smtpDefault: Boolean(process.env.SMTP_URL) };
}

/** Whether the named env var exists on this (web) server. The worker may have a different environment. */
export const envVarSet = (name: string) => Boolean(process.env[name]);
