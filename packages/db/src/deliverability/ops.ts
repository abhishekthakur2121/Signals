import { sql } from 'drizzle-orm';
import { rowsOf, type Tx } from '../tenant';
import { chooseWinner, splitRecipients, type VariantStats } from './abtest';
import type { DnsReport } from './dns';
import { describeBreach, evaluateSafety, settingsFromRow, type Breach, type SafetySettings } from './safety';
import { nextWindowStart, parseSendWindow, resolveTimezone } from './sendwindow';
import { effectiveDailyLimit, type Warmup } from './warmup';

/**
 * Database side of the deliverability features. Every function runs inside the caller's
 * withTenant() transaction for one business.
 */

export async function getDeliverabilitySettings(tx: Tx, orgId: string): Promise<SafetySettings> {
  const [r] = rowsOf<Record<string, unknown>>(await tx.execute(sql`
    SELECT timezone, auto_pause, min_sends, max_bounce_rate, max_complaint_rate, max_unsubscribe_rate, rolling_days, alert_email
    FROM deliverability_settings WHERE organization_id = ${orgId}`));
  return settingsFromRow(r);
}

// ───────────────────────── warm-up ─────────────────────────

export interface MailboxWarmupRow {
  daily_limit: number;
  warmup_start_date: string | Date | null;
  warmup_start_volume: number | null;
  warmup_growth_pct: number | string | null;
  warmup_target: number | null;
}

export const warmupOf = (r: MailboxWarmupRow): Warmup | null => r.warmup_start_date
  ? { startDate: r.warmup_start_date, startVolume: Number(r.warmup_start_volume ?? 20), growthPct: Number(r.warmup_growth_pct ?? 20), target: r.warmup_target }
  : null;

export const mailboxLimitToday = (r: MailboxWarmupRow, now = new Date()) => effectiveDailyLimit(r.daily_limit, warmupOf(r), now);

// ───────────────────────── send windows ─────────────────────────

/**
 * Dispatcher hook. If the message's campaign has a send window and it is currently outside it
 * in the recipient's time zone, moves the message to the next window start and returns true.
 */
export async function deferOutsideSendWindow(tx: Tx, orgId: string, messageId: string, now: Date): Promise<boolean> {
  const [r] = rowsOf<{ send_window: unknown; contact_tz: string | null; org_tz: string | null }>(await tx.execute(sql`
    SELECT cp.send_window, c.timezone AS contact_tz, ds.timezone AS org_tz
    FROM messages m
    JOIN campaigns cp ON cp.organization_id = m.organization_id AND cp.id = m.campaign_id
    JOIN contacts c ON c.organization_id = m.organization_id AND c.id = m.contact_id
    LEFT JOIN deliverability_settings ds ON ds.organization_id = m.organization_id
    WHERE m.organization_id = ${orgId} AND m.id = ${messageId} AND cp.send_window IS NOT NULL`));
  if (!r) return false;
  const w = parseSendWindow(typeof r.send_window === 'string' ? JSON.parse(r.send_window) : r.send_window);
  if (!w) return false;
  const next = nextWindowStart(now, w, resolveTimezone(r.contact_tz, r.org_tz ?? settingsFromRow(null).timezone));
  if (!next) return false;
  await tx.execute(sql`UPDATE messages SET scheduled_for = ${next} WHERE organization_id = ${orgId} AND id = ${messageId}`);
  return true;
}

// ───────────────────────── A/B subject tests ─────────────────────────

/** Far-future marker for messages held back until the A/B winner is chosen. */
export const HELD = 'infinity';

/**
 * Splits a started campaign's queued messages between its subject variants. With an auto-winner
 * test portion, the remainder is held (scheduled for 'infinity') until decideAbWinners() runs.
 * Idempotent: only touches campaign messages that have no variant yet.
 */
export async function assignAbVariants(tx: Tx, orgId: string, campaignId: string): Promise<{ assigned: number; held: number }> {
  const [cp] = rowsOf<{ subject_variants: string[] | null; ab_test_pct: number | null }>(await tx.execute(sql`
    SELECT subject_variants, ab_test_pct FROM campaigns WHERE organization_id = ${orgId} AND id = ${campaignId}`));
  const n = cp?.subject_variants?.length ?? 0;
  if (!cp || n < 2) return { assigned: 0, held: 0 };
  const msgs = rowsOf<{ id: string; contact_id: string }>(await tx.execute(sql`
    SELECT id, contact_id FROM messages
    WHERE organization_id = ${orgId} AND campaign_id = ${campaignId} AND kind = 'campaign' AND status = 'queued' AND ab_variant IS NULL
      AND scheduled_for IS DISTINCT FROM ${HELD}::timestamptz`));
  if (msgs.length === 0) return { assigned: 0, held: 0 };
  const split = splitRecipients(campaignId, msgs.map((m) => m.contact_id), n, cp.ab_test_pct);
  const byContact = new Map(msgs.map((m) => [m.contact_id, m.id]));
  for (let v = 0; v < n; v++) {
    const ids = [...split.assigned].filter(([, x]) => x === v).map(([c]) => byContact.get(c)!);
    if (ids.length) {
      await tx.execute(sql`UPDATE messages SET ab_variant = ${v} WHERE organization_id = ${orgId} AND id = ANY (${`{${ids.join(',')}}`}::uuid[])`);
    }
  }
  const held = split.held.map((c) => byContact.get(c)!);
  if (held.length) {
    await tx.execute(sql`UPDATE messages SET scheduled_for = ${HELD}::timestamptz WHERE organization_id = ${orgId} AND id = ANY (${`{${held.join(',')}}`}::uuid[])`);
  }
  return { assigned: split.assigned.size, held: held.length };
}

export interface VariantReportRow extends VariantStats { subject: string; winner: boolean }

/** Per-variant sent, genuine clicks (distinct recipients) and replies. */
export async function variantReport(tx: Tx, orgId: string, campaignId: string, rulesetVersion: number): Promise<VariantReportRow[]> {
  const [cp] = rowsOf<{ subject_variants: string[] | null; ab_winner: number | null }>(await tx.execute(sql`
    SELECT subject_variants, ab_winner FROM campaigns WHERE organization_id = ${orgId} AND id = ${campaignId}`));
  if (!cp?.subject_variants) return [];
  const rows = rowsOf<{ variant: number; sent: number; genuine: number; replies: number }>(await tx.execute(sql`
    SELECT m.ab_variant AS variant,
      count(*) FILTER (WHERE m.accepted_at IS NOT NULL)::int AS sent,
      count(*) FILTER (WHERE EXISTS (
        SELECT 1 FROM raw_events e
        JOIN event_classifications k ON k.organization_id = e.organization_id AND k.event_id = e.id AND k.ruleset_version = ${rulesetVersion}
        WHERE e.organization_id = m.organization_id AND e.message_id = m.id AND e.type = 'click' AND k.class = 'likely_human'))::int AS genuine,
      count(*) FILTER (WHERE EXISTS (
        SELECT 1 FROM inbound_events i WHERE i.organization_id = m.organization_id AND i.message_id = m.id AND i.type = 'reply'))::int AS replies
    FROM messages m
    WHERE m.organization_id = ${orgId} AND m.campaign_id = ${campaignId} AND m.kind = 'campaign' AND m.ab_variant IS NOT NULL
    GROUP BY m.ab_variant`));
  return cp.subject_variants.map((subject, variant) => {
    const r = rows.find((x) => Number(x.variant) === variant);
    return { variant, subject, sent: r?.sent ?? 0, genuineClicks: r?.genuine ?? 0, replies: r?.replies ?? 0, winner: cp.ab_winner === variant };
  });
}

/**
 * Auto-winner: for campaigns whose test portion has finished sending and waited ab_wait_hours,
 * pick the variant with the best genuine-click rate and release the held recipients with it.
 */
export async function decideAbWinners(tx: Tx, orgId: string, rulesetVersion: number, now: Date): Promise<number> {
  const due = rowsOf<{ id: string }>(await tx.execute(sql`
    SELECT cp.id FROM campaigns cp
    WHERE cp.organization_id = ${orgId} AND cp.status = 'sending' AND cp.subject_variants IS NOT NULL
      AND cp.ab_test_pct IS NOT NULL AND cp.ab_winner IS NULL
      AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.organization_id = cp.organization_id AND m.campaign_id = cp.id
                        AND m.kind = 'campaign' AND m.ab_variant IS NOT NULL AND m.status IN ('queued', 'dispatching'))
      AND COALESCE((SELECT max(m.accepted_at) FROM messages m WHERE m.organization_id = cp.organization_id AND m.campaign_id = cp.id
                      AND m.kind = 'campaign' AND m.ab_variant IS NOT NULL), cp.started_at, ${now}::timestamptz)
          + make_interval(hours => cp.ab_wait_hours) <= ${now}::timestamptz
    FOR UPDATE OF cp SKIP LOCKED`));
  for (const c of due) {
    const winner = chooseWinner(await variantReport(tx, orgId, c.id, rulesetVersion));
    await tx.execute(sql`UPDATE campaigns SET ab_winner = ${winner}, ab_decided_at = ${now} WHERE organization_id = ${orgId} AND id = ${c.id}`);
    await tx.execute(sql`
      UPDATE messages SET ab_variant = ${winner}, scheduled_for = NULL
      WHERE organization_id = ${orgId} AND campaign_id = ${c.id} AND kind = 'campaign' AND status = 'queued' AND ab_variant IS NULL`);
  }
  return due.length;
}

// ───────────────────────── auto-pause ─────────────────────────

interface StatRow { id: string; name: string; sent: number; hard: number; complaints: number; unsubs: number }

/** Rates for sent mail (accepted or hard-bounced) matching a filter on messages m. */
const statsSelect = (rulesFrom: ReturnType<typeof sql>) => sql`
  count(*)::int AS sent,
  count(*) FILTER (WHERE m.bounce_type = 'hard')::int AS hard,
  count(*) FILTER (WHERE EXISTS (SELECT 1 FROM inbound_events i WHERE i.organization_id = m.organization_id AND i.message_id = m.id AND i.type = 'complaint'))::int AS complaints,
  count(*) FILTER (WHERE EXISTS (SELECT 1 FROM inbound_events i WHERE i.organization_id = m.organization_id AND i.message_id = m.id AND i.type = 'unsubscribe'))::int AS unsubs
  ${rulesFrom}`;

const toStats = (r: StatRow) => ({ sent: r.sent, hardBounces: r.hard, complaints: r.complaints, unsubscribes: r.unsubs });

export interface PauseResult { campaigns: { id: string; breach: Breach }[]; mailboxes: { id: string; breach: Breach }[] }

/**
 * Pauses sending campaigns and active mailboxes whose bounce, complaint or unsubscribe rate is
 * over the business's thresholds. Each pause writes a deliverability alert and emails the
 * business (through the normal notification safety rails).
 *
 *   campaign  every email of the campaign (since the last resume after an auto-pause)
 *   mailbox   emails from the mailbox in the last rolling_days (since the last resume)
 */
export async function runAutoPause(tx: Tx, orgId: string, now: Date, appOrigin?: string): Promise<PauseResult> {
  const out: PauseResult = { campaigns: [], mailboxes: [] };
  const s = await getDeliverabilitySettings(tx, orgId);
  if (!s.autoPause) return out;
  const sentFilter = sql`(m.accepted_at IS NOT NULL OR m.bounce_type IS NOT NULL)`;

  const camps = rowsOf<StatRow>(await tx.execute(sql`
    SELECT cp.id, cp.name, ${statsSelect(sql`
    FROM campaigns cp JOIN messages m ON m.organization_id = cp.organization_id AND m.campaign_id = cp.id
    WHERE cp.organization_id = ${orgId} AND cp.status = 'sending' AND ${sentFilter}
      AND COALESCE(m.accepted_at, m.dispatch_started_at, m.created_at) >= COALESCE(cp.safety_reset_at, '-infinity'::timestamptz)
    GROUP BY cp.id, cp.name`)}`));
  for (const c of camps) {
    const b = evaluateSafety(toStats(c), s);
    if (!b) continue;
    const reason = describeBreach(b);
    const [u] = rowsOf(await tx.execute(sql`
      UPDATE campaigns SET status = 'paused', paused_reason = ${`Auto-paused: ${reason}`}
      WHERE organization_id = ${orgId} AND id = ${c.id} AND status = 'sending' RETURNING id`));
    if (!u) continue;
    await raiseAlert(tx, orgId, s, {
      source: 'auto_pause_campaign', campaignId: c.id, mailboxId: null, severity: 'critical',
      title: `Campaign auto-paused: ${b.metric === 'bounce' ? 'too many hard bounces' : b.metric === 'complaint' ? 'spam complaints' : 'too many unsubscribes'}`,
      target: `${c.name} · ${reason}`,
      action: b.metric === 'bounce'
        ? 'Clean the list (remove old or guessed addresses, verify the rest), then resume the campaign.'
        : b.metric === 'complaint'
          ? 'Check the audience had a reason to hear from you and the email is relevant; make unsubscribing easy. Resume only once fixed.'
          : 'Review targeting and the message, then resume.',
    }, appOrigin);
    out.campaigns.push({ id: c.id, breach: b });
  }

  const boxes = rowsOf<StatRow>(await tx.execute(sql`
    SELECT mb.id, mb.address AS name, ${statsSelect(sql`
    FROM mailboxes mb JOIN messages m ON m.organization_id = mb.organization_id AND m.mailbox_id = mb.id
    WHERE mb.organization_id = ${orgId} AND mb.status = 'active' AND ${sentFilter}
      AND COALESCE(m.accepted_at, m.dispatch_started_at, m.created_at) >= GREATEST(
            ${now}::timestamptz - make_interval(days => ${s.rollingDays}), COALESCE(mb.safety_reset_at, '-infinity'::timestamptz))
    GROUP BY mb.id, mb.address`)}`));
  for (const m of boxes) {
    const b = evaluateSafety(toStats(m), s);
    if (!b) continue;
    const reason = describeBreach(b);
    const [u] = rowsOf(await tx.execute(sql`
      UPDATE mailboxes SET status = 'paused', paused_reason = ${`Auto-paused: ${reason} over the last ${s.rollingDays} days`}
      WHERE organization_id = ${orgId} AND id = ${m.id} AND status = 'active' RETURNING id`));
    if (!u) continue;
    await raiseAlert(tx, orgId, s, {
      source: 'auto_pause_mailbox', campaignId: null, mailboxId: m.id, severity: 'critical',
      title: 'Mailbox auto-paused', target: `${m.name} · ${reason}`,
      action: 'Nothing is sent from this mailbox until it is resumed on the Mailboxes page. Check its recent campaigns and DNS (SPF, DKIM, DMARC) first.',
    }, appOrigin);
    out.mailboxes.push({ id: m.id, breach: b });
  }
  return out;
}

interface AlertInput {
  source: 'auto_pause_campaign' | 'auto_pause_mailbox' | 'dns';
  campaignId: string | null; mailboxId: string | null;
  severity: 'info' | 'warning' | 'critical'; title: string; target: string; action: string;
}

async function raiseAlert(tx: Tx, orgId: string, s: SafetySettings, a: AlertInput, appOrigin?: string): Promise<string> {
  const [row] = rowsOf<{ id: string }>(await tx.execute(sql`
    INSERT INTO deliverability_alerts (organization_id, severity, title, target, action, source, campaign_id, mailbox_id)
    VALUES (${orgId}, ${a.severity}, ${a.title}, ${a.target}, ${a.action}, ${a.source}, ${a.campaignId}, ${a.mailboxId})
    RETURNING id`));
  const [o] = rowsOf<{ slug: string; name: string }>(await tx.execute(sql`SELECT slug, name FROM organizations WHERE id = ${orgId}`));
  const link = appOrigin && o ? `\n\nDetails: ${appOrigin.replace(/\/$/, '')}/b/${o.slug}/deliverability` : '';
  for (const to of await alertRecipients(tx, orgId, s)) {
    await tx.execute(sql`
      INSERT INTO notifications (organization_id, kind, to_email, subject, text_body, dedupe_key)
      VALUES (${orgId}, 'deliverability_alert', ${to}, ${`[${o?.name ?? 'Signal'}] ${a.title}`.slice(0, 300)},
              ${`${a.title}\n\n${a.target}\n\nWhat to do: ${a.action}${link}`}, ${`deliv:${row!.id}:${to.toLowerCase()}`})
      ON CONFLICT (organization_id, dedupe_key) DO NOTHING`);
  }
  return row!.id;
}

/** The configured alert address, else the business's owners and admins, else the group admins. */
export async function alertRecipients(tx: Tx, orgId: string, s: SafetySettings): Promise<string[]> {
  if (s.alertEmail) return [s.alertEmail];
  const owners = rowsOf<{ email: string }>(await tx.execute(sql`
    SELECT u.email FROM memberships ms JOIN users u ON u.id = ms.user_id
    WHERE ms.organization_id = ${orgId} AND ms.role IN ('owner', 'admin') AND u.disabled_at IS NULL ORDER BY u.email LIMIT 5`));
  if (owners.length) return owners.map((r) => r.email);
  return rowsOf<{ email: string }>(await tx.execute(sql`
    SELECT u.email FROM users u JOIN organizations o ON o.group_id = u.group_id
    WHERE o.id = ${orgId} AND u.group_role = 'group_admin' AND u.disabled_at IS NULL ORDER BY u.email LIMIT 5`)).map((r) => r.email);
}

// ───────────────────────── DNS results ─────────────────────────

export interface DomainDnsTarget { id: string; domain: string; dkimSelector: string | null; spfInclude: string | null; providers: string[] }

/** Domains to check: all of the business's, or only those not checked within maxAgeHours. */
export async function domainsToCheck(tx: Tx, orgId: string, opts: { domainId?: string; maxAgeHours?: number } = {}): Promise<DomainDnsTarget[]> {
  const rows = rowsOf<{ id: string; domain: string; dkim_selector: string | null; spf_include: string | null; providers: string[] | string | null }>(await tx.execute(sql`
    SELECT d.id, d.domain, d.dkim_selector, d.spf_include,
           COALESCE((SELECT array_agg(DISTINCT mb.provider) FROM mailboxes mb WHERE mb.organization_id = d.organization_id AND mb.domain_id = d.id), '{}') AS providers
    FROM sending_domains d
    WHERE d.organization_id = ${orgId}
      AND (${opts.domainId ?? null}::uuid IS NULL OR d.id = ${opts.domainId ?? null}::uuid)
      AND (${opts.maxAgeHours ?? null}::int IS NULL OR d.dns_checked_at IS NULL
           OR d.dns_checked_at < now() - make_interval(hours => ${opts.maxAgeHours ?? 0}))
    ORDER BY d.dns_checked_at NULLS FIRST, d.domain`));
  return rows.map((r) => ({
    id: r.id, domain: r.domain, dkimSelector: r.dkim_selector, spfInclude: r.spf_include,
    providers: Array.isArray(r.providers) ? r.providers : String(r.providers ?? '').replace(/^\{|\}$/g, '').split(',').filter(Boolean),
  }));
}

/** Stores a DNS report and keeps one open 'dns' alert per failing domain (resolved once it passes). */
export async function saveDnsReport(tx: Tx, orgId: string, domainId: string, r: DnsReport): Promise<void> {
  await tx.execute(sql`
    UPDATE sending_domains SET spf_status = ${r.spf.status}, dkim_status = ${r.dkim.status}, dmarc_status = ${r.dmarc.status},
      mx_status = ${r.mx.status}, dns_results = ${JSON.stringify(r)}::jsonb, dns_checked_at = ${new Date(r.checkedAt)}
    WHERE organization_id = ${orgId} AND id = ${domainId}`);
  const failing = (['spf', 'dkim', 'dmarc', 'mx'] as const).filter((k) => r[k].status === 'fail');
  if (failing.length === 0) {
    await tx.execute(sql`
      UPDATE deliverability_alerts SET resolved_at = now()
      WHERE organization_id = ${orgId} AND source = 'dns' AND target = ${r.domain} AND resolved_at IS NULL`);
    return;
  }
  const title = `DNS check failing: ${failing.map((k) => k.toUpperCase()).join(', ')}`;
  const action = failing.map((k) => r[k].fix).filter(Boolean).join(' ');
  const [open] = rowsOf<{ id: string }>(await tx.execute(sql`
    SELECT id FROM deliverability_alerts WHERE organization_id = ${orgId} AND source = 'dns' AND target = ${r.domain} AND resolved_at IS NULL LIMIT 1`));
  if (open) {
    await tx.execute(sql`UPDATE deliverability_alerts SET title = ${title}, action = ${action} WHERE id = ${open.id}`);
  } else {
    await tx.execute(sql`
      INSERT INTO deliverability_alerts (organization_id, severity, title, target, action, source)
      VALUES (${orgId}, 'warning', ${title}, ${r.domain}, ${action}, 'dns')`);
  }
}
