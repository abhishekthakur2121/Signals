import 'server-only';
import {
  mailboxLimitToday, onboardingStatus, rowsOf, warmupOf, withTenant, type OnboardingStatus, type OrgRole, type TenantContext, type Tx,
} from '@signal/db';
import { CURRENT_RULESET } from '@signal/engagement';
import { sql } from 'drizzle-orm';
import type { Actor } from './auth/actor';
import { businessHealth, worstDns, type DnsState, type HealthVerdict } from './business-health';
import { db } from './db';

const RS = CURRENT_RULESET.version;
const q = async <R>(tx: Tx, query: ReturnType<typeof sql>) => rowsOf<R>(await tx.execute(query));
const idArray = (ids: readonly string[]) => sql`ARRAY[${sql.join(ids.map((i) => sql`${i}::uuid`), sql`, `)}]::uuid[]`;
export const logoUrl = (id: string, version: string | null | undefined) => (version ? `/api/businesses/${id}/logo?v=${version}` : null);

export interface PortfolioRow {
  id: string; slug: string; name: string; color: string; initials: string | null; logo: string | null;
  archived: boolean; archivedAt: string | null; createdAt: string;
  industry: string | null; website: string | null; country: string; city: string | null;
  myRole: string;
  contacts: number; sent: number; delivered: number; genuineClickers: number; replies: number; complaints: number; hardBounces: number;
  openLeads: number; hotLeads: number;
  mailboxesActive: number; mailboxesTotal: number; warmingUp: number; domains: number; dns: DnsState;
  autoPause: boolean; autoPaused: number; alertsCritical: number; alertsWarning: number;
  onboarding: OnboardingStatus; verdict: HealthVerdict; spark: number[];
}

/**
 * Every business the user can open, with 30-day KPIs. Group admins also see archived businesses
 * (marked); everybody else only sees active ones. Genuine clicks are clicks classified
 * likely_human by the current rules: scanners and bots never count.
 */
export async function loadPortfolio(actor: Actor): Promise<PortfolioRow[]> {
  const visible = actor.directory.filter((b) => actor.orgIds.includes(b.id) && (!b.archived || actor.groupRole === 'group_admin'));
  if (visible.length === 0) return [];
  const ids = visible.map((b) => b.id);
  const ctx: TenantContext = { userId: actor.userId, groupId: actor.groupId, orgIds: ids };
  return withTenant(db(), ctx, async (tx) => {
    const orgs = await q<{
      id: string; slug: string; name: string; color: string; archived_at: string | null; created_at: string; onboarding_completed_at: string | null;
      initials: string | null; logo_version: string | null; industry: string | null; website: string | null; country: string | null; city: string | null;
      auto_pause: boolean | null;
    }>(tx, sql`
      SELECT o.id, o.slug, o.name, o.color, o.archived_at::text, o.created_at::text, o.onboarding_completed_at::text,
             p.initials, CASE WHEN p.logo IS NOT NULL THEN extract(epoch FROM p.logo_updated_at)::bigint::text END AS logo_version,
             p.industry, p.website, p.country, p.city, ds.auto_pause
      FROM organizations o
      LEFT JOIN business_profiles p ON p.organization_id = o.id
      LEFT JOIN deliverability_settings ds ON ds.organization_id = o.id
      WHERE o.id = ANY(${idArray(ids)})`);

    const totals = await q<{ org: string; sent: number; delivered: number; replies: number; complaints: number; hard: number }>(tx, sql`
      SELECT organization_id AS org, coalesce(sum(attempted),0)::int AS sent, coalesce(sum(accepted),0)::int AS delivered,
             coalesce(sum(replies),0)::int AS replies, coalesce(sum(complaints),0)::int AS complaints, coalesce(sum(hard_bounces),0)::int AS hard
      FROM rollup_campaign_daily
      WHERE organization_id = ANY(${idArray(ids)}) AND ruleset_version = ${RS} AND day >= current_date - 30
      GROUP BY organization_id`);
    const clickers = await q<{ org: string; n: number }>(tx, sql`
      SELECT m.organization_id AS org, count(DISTINCT m.contact_id)::int AS n
      FROM raw_events e
      JOIN messages m ON m.organization_id = e.organization_id AND m.id = e.message_id
      JOIN event_classifications k ON k.event_id = e.id AND k.ruleset_version = ${RS}
      WHERE e.organization_id = ANY(${idArray(ids)}) AND e.type = 'click' AND k.class = 'likely_human'
        AND e.occurred_at >= current_date - 30
      GROUP BY m.organization_id`);
    const counts = await q<{ org: string; contacts: number; open_leads: number; hot_leads: number; crit: number; warn: number; auto_paused: number }>(tx, sql`
      SELECT o.id AS org,
        (SELECT count(*)::int FROM contacts c WHERE c.organization_id = o.id AND c.status <> 'erased') AS contacts,
        (SELECT count(*)::int FROM leads l WHERE l.organization_id = o.id AND l.status IN ('new', 'contacted', 'qualified')) AS open_leads,
        (SELECT count(*)::int FROM leads l WHERE l.organization_id = o.id AND l.status IN ('new', 'contacted', 'qualified') AND l.score >= o.hot_threshold) AS hot_leads,
        (SELECT count(*)::int FROM deliverability_alerts a WHERE a.organization_id = o.id AND a.resolved_at IS NULL AND a.severity = 'critical') AS crit,
        (SELECT count(*)::int FROM deliverability_alerts a WHERE a.organization_id = o.id AND a.resolved_at IS NULL AND a.severity = 'warning') AS warn,
        (SELECT count(*)::int FROM mailboxes mb WHERE mb.organization_id = o.id AND mb.status = 'paused' AND mb.paused_reason IS NOT NULL)
          + (SELECT count(*)::int FROM campaigns c WHERE c.organization_id = o.id AND c.status = 'paused' AND c.paused_reason IS NOT NULL
               AND c.paused_reason <> 'Business archived') AS auto_paused
      FROM organizations o WHERE o.id = ANY(${idArray(ids)})`);
    const boxes = await q<{
      org: string; status: string; daily_limit: number; warmup_start_date: string | null; warmup_start_volume: number | null;
      warmup_growth_pct: string | null; warmup_target: number | null;
    }>(tx, sql`
      SELECT organization_id AS org, status, daily_limit, warmup_start_date::text, warmup_start_volume, warmup_growth_pct, warmup_target
      FROM mailboxes WHERE organization_id = ANY(${idArray(ids)})`);
    const dns = await q<{ org: string; spf: string; dkim: string; dmarc: string; mx: string; checked: boolean }>(tx, sql`
      SELECT organization_id AS org, spf_status AS spf, dkim_status AS dkim, dmarc_status AS dmarc, mx_status AS mx, dns_checked_at IS NOT NULL AS checked
      FROM sending_domains WHERE organization_id = ANY(${idArray(ids)})`);
    const spark = await q<{ org: string; wk: string; n: number }>(tx, sql`
      SELECT organization_id AS org, date_trunc('week', day)::date::text AS wk, sum(attempted)::int AS n
      FROM rollup_campaign_daily
      WHERE organization_id = ANY(${idArray(ids)}) AND ruleset_version = ${RS} AND day >= current_date - 56
      GROUP BY 1, 2`);
    const weeks = Array.from({ length: 8 }, (_, i) => {
      const d = new Date();
      d.setUTCDate(d.getUTCDate() - (7 - i) * 7);
      d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
      return d.toISOString().slice(0, 10);
    });

    const out: PortfolioRow[] = [];
    for (const o of orgs) {
      const t = totals.find((x) => x.org === o.id);
      const c = counts.find((x) => x.org === o.id);
      const mine = boxes.filter((b) => b.org === o.id);
      const doms = dns.filter((d) => d.org === o.id);
      const onboarding = await onboardingStatus(tx, o.id);
      const dnsState = worstDns(doms.flatMap((d) => (d.checked ? [d.spf, d.dkim, d.dmarc, d.mx] : ['unknown'])));
      const warmingUp = mine.filter((b) => b.status === 'active' && warmupOf(b) && mailboxLimitToday(b) < b.daily_limit).length;
      const row = {
        id: o.id, slug: o.slug, name: o.name, color: o.color, initials: o.initials, logo: logoUrl(o.id, o.logo_version),
        archived: !!o.archived_at, archivedAt: o.archived_at, createdAt: o.created_at,
        industry: o.industry, website: o.website, country: o.country ?? 'GB', city: o.city,
        myRole: actor.groupRole === 'group_admin' ? 'Group admin' : actor.groupRole === 'group_analyst' ? 'Group analyst' : roleOf(actor.roles[o.id]),
        contacts: c?.contacts ?? 0, sent: t?.sent ?? 0, delivered: t?.delivered ?? 0, genuineClickers: clickers.find((x) => x.org === o.id)?.n ?? 0,
        replies: t?.replies ?? 0, complaints: t?.complaints ?? 0, hardBounces: t?.hard ?? 0,
        openLeads: c?.open_leads ?? 0, hotLeads: c?.hot_leads ?? 0,
        mailboxesActive: mine.filter((b) => b.status === 'active').length, mailboxesTotal: mine.length, warmingUp,
        domains: doms.length, dns: dnsState, autoPause: o.auto_pause ?? true, autoPaused: c?.auto_paused ?? 0,
        alertsCritical: c?.crit ?? 0, alertsWarning: c?.warn ?? 0, onboarding,
        spark: weeks.map((w) => spark.find((s) => s.org === o.id && s.wk === w)?.n ?? 0),
      };
      out.push({
        ...row,
        verdict: businessHealth({
          archived: row.archived, onboardingDone: onboarding.done, onboardingTotal: onboarding.total, onboardingCompleted: !!onboarding.completedAt,
          dns: dnsState, mailboxesActive: row.mailboxesActive, autoPaused: row.autoPaused, alertsCritical: row.alertsCritical,
          alertsWarning: row.alertsWarning, delivered: row.delivered, complaints: row.complaints, hardBounces: row.hardBounces,
        }),
      });
    }
    return out.sort((a, b) => Number(a.archived) - Number(b.archived) || a.name.localeCompare(b.name));
  });
}

const roleOf = (r: OrgRole | undefined) => (r ? r[0]!.toUpperCase() + r.slice(1) : 'Member');

export interface BusinessRecord {
  id: string; slug: string; name: string; color: string; createdAt: string; createdBy: string | null;
  archivedAt: string | null; archivedBy: string | null;
  openTracking: boolean; clickTracking: boolean; retentionMonths: number; networkDataRetentionDays: number; requireMfa: boolean;
  leadThreshold: number; hotThreshold: number;
  timezone: string; autoPause: boolean;
  logo: string | null;
  profile: {
    initials: string | null; website: string | null; industry: string | null; description: string | null; employeeRange: string | null;
    foundedYear: number | null; phone: string | null; linkedinUrl: string | null; currency: string; country: string;
    legalName: string | null; companyNumber: string | null; addressLine1: string | null; addressLine2: string | null; city: string | null;
    region: string | null; postalCode: string | null; senderName: string | null; replyTo: string | null; signature: string | null;
    updatedAt: string | null; updatedBy: string | null;
  };
  team: { userId: string; name: string; email: string; role: OrgRole; active: boolean }[];
  groupUsers: { userId: string; name: string; email: string; groupRole: string }[];
  domains: { id: string; domain: string; spf: string; dkim: string; dmarc: string; mx: string; checkedAt: string | null }[];
  mailboxes: { id: string; address: string; displayName: string; provider: string; status: string; dailyLimit: number; limitToday: number; warming: boolean; pausedReason: string | null }[];
  workflows: { active: number; total: number };
  forms: number;
  activity: { id: string; action: string; at: string; actor: string | null; entityType: string | null; metadata: Record<string, unknown> }[];
}

/** The company record of one business (profile, settings, team, sending set-up and recent activity). */
export async function loadBusinessRecord(ctx: TenantContext, orgId: string, groupId: string): Promise<BusinessRecord | null> {
  return withTenant(db(), ctx, async (tx) => {
    const [o] = await q<Record<string, unknown>>(tx, sql`
      SELECT o.id, o.slug, o.name, o.color, o.created_at::text, cu.name AS created_by, o.archived_at::text, au.name AS archived_by,
             o.open_tracking_enabled, o.click_tracking_enabled, o.retention_months, o.network_data_retention_days, o.require_mfa,
             o.lead_threshold, o.hot_threshold,
             COALESCE(ds.timezone, 'Europe/London') AS timezone, COALESCE(ds.auto_pause, true) AS auto_pause,
             p.initials, p.website, p.industry, p.description, p.employee_range, p.founded_year, p.phone, p.linkedin_url,
             COALESCE(p.currency, 'GBP') AS currency, COALESCE(p.country, 'GB') AS country, p.legal_name, p.company_number,
             p.address_line1, p.address_line2, p.city, p.region, p.postal_code, p.sender_name, p.reply_to, p.signature,
             p.updated_at::text AS p_updated_at, pu.name AS p_updated_by,
             CASE WHEN p.logo IS NOT NULL THEN extract(epoch FROM p.logo_updated_at)::bigint::text END AS logo_version
      FROM organizations o
      LEFT JOIN business_profiles p ON p.organization_id = o.id
      LEFT JOIN deliverability_settings ds ON ds.organization_id = o.id
      LEFT JOIN users cu ON cu.id = o.created_by
      LEFT JOIN users au ON au.id = o.archived_by
      LEFT JOIN users pu ON pu.id = p.updated_by
      WHERE o.id = ${orgId}`);
    if (!o) return null;
    const s = (k: string) => (o[k] == null ? null : String(o[k]));
    const team = await q<{ user_id: string; name: string; email: string; role: OrgRole; deactivated_at: string | null }>(tx, sql`
      SELECT u.id AS user_id, u.name, u.email, m.role, m.deactivated_at FROM memberships m JOIN users u ON u.id = m.user_id
      WHERE m.organization_id = ${orgId} AND u.group_id = ${groupId} AND u.disabled_at IS NULL
      ORDER BY (m.deactivated_at IS NOT NULL), array_position(ARRAY['owner','admin','analyst','member','viewer'], m.role), lower(u.name)`);
    const groupUsers = await q<{ user_id: string; name: string; email: string; group_role: string }>(tx, sql`
      SELECT id AS user_id, name, email, group_role FROM users WHERE group_id = ${groupId} AND group_role IS NOT NULL AND disabled_at IS NULL ORDER BY lower(name)`);
    const domains = await q<{ id: string; domain: string; spf: string; dkim: string; dmarc: string; mx: string; checked_at: string | null }>(tx, sql`
      SELECT id, domain, spf_status AS spf, dkim_status AS dkim, dmarc_status AS dmarc, mx_status AS mx, dns_checked_at::text AS checked_at
      FROM sending_domains WHERE organization_id = ${orgId} ORDER BY domain`);
    const boxes = await q<{
      id: string; address: string; display_name: string; provider: string; status: string; daily_limit: number; paused_reason: string | null;
      warmup_start_date: string | null; warmup_start_volume: number | null; warmup_growth_pct: string | null; warmup_target: number | null;
    }>(tx, sql`
      SELECT id, address, display_name, provider, status, daily_limit, paused_reason, warmup_start_date::text, warmup_start_volume, warmup_growth_pct, warmup_target
      FROM mailboxes WHERE organization_id = ${orgId} ORDER BY address`);
    const [wf] = await q<{ active: number; total: number }>(tx, sql`
      SELECT count(*) FILTER (WHERE is_active)::int AS active, count(*)::int AS total FROM workflows WHERE organization_id = ${orgId}`);
    const [forms] = await q<{ n: number }>(tx, sql`SELECT count(*)::int AS n FROM inbound_forms WHERE organization_id = ${orgId} AND active`);
    const activity = await q<{ id: string; action: string; at: string; actor: string | null; entity_type: string | null; metadata: Record<string, unknown> | string }>(tx, sql`
      SELECT a.id::text, a.action, a.at::text, u.name AS actor, a.entity_type, a.metadata
      FROM audit_log a LEFT JOIN users u ON u.id = a.actor_user_id
      WHERE a.organization_id = ${orgId} AND a.action NOT LIKE 'auth.%' AND a.action NOT IN ('event.inspected', 'campaign.recipients_viewed', 'privacy.lookup')
      ORDER BY a.id DESC LIMIT 12`);

    return {
      id: String(o.id), slug: String(o.slug), name: String(o.name), color: String(o.color), createdAt: String(o.created_at), createdBy: s('created_by'),
      archivedAt: s('archived_at'), archivedBy: s('archived_by'),
      openTracking: !!o.open_tracking_enabled, clickTracking: !!o.click_tracking_enabled, retentionMonths: Number(o.retention_months),
      networkDataRetentionDays: Number(o.network_data_retention_days), requireMfa: !!o.require_mfa,
      leadThreshold: Number(o.lead_threshold), hotThreshold: Number(o.hot_threshold),
      timezone: String(o.timezone), autoPause: !!o.auto_pause, logo: logoUrl(String(o.id), s('logo_version')),
      profile: {
        initials: s('initials'), website: s('website'), industry: s('industry'), description: s('description'), employeeRange: s('employee_range'),
        foundedYear: o.founded_year == null ? null : Number(o.founded_year), phone: s('phone'), linkedinUrl: s('linkedin_url'),
        currency: String(o.currency), country: String(o.country), legalName: s('legal_name'), companyNumber: s('company_number'),
        addressLine1: s('address_line1'), addressLine2: s('address_line2'), city: s('city'), region: s('region'), postalCode: s('postal_code'),
        senderName: s('sender_name'), replyTo: s('reply_to'), signature: s('signature'), updatedAt: s('p_updated_at'), updatedBy: s('p_updated_by'),
      },
      team: team.map((m) => ({ userId: m.user_id, name: m.name, email: m.email, role: m.role, active: !m.deactivated_at })),
      groupUsers: groupUsers.map((g) => ({ userId: g.user_id, name: g.name, email: g.email, groupRole: g.group_role })),
      domains: domains.map((d) => ({ id: d.id, domain: d.domain, spf: d.spf, dkim: d.dkim, dmarc: d.dmarc, mx: d.mx, checkedAt: d.checked_at })),
      mailboxes: boxes.map((b) => {
        const limitToday = mailboxLimitToday(b);
        return {
          id: b.id, address: b.address, displayName: b.display_name, provider: b.provider, status: b.status, dailyLimit: b.daily_limit,
          limitToday, warming: !!warmupOf(b) && limitToday < b.daily_limit, pausedReason: b.paused_reason,
        };
      }),
      workflows: { active: wf?.active ?? 0, total: wf?.total ?? 0 },
      forms: forms?.n ?? 0,
      activity: activity.map((a) => ({
        id: a.id, action: a.action, at: a.at, actor: a.actor, entityType: a.entity_type,
        metadata: typeof a.metadata === 'string' ? (JSON.parse(a.metadata) as Record<string, unknown>) : (a.metadata ?? {}),
      })),
    };
  });
}

/** Users of the group who could be added to a new business (not group users, not disabled). */
export async function listGroupPeople(actor: Actor): Promise<{ id: string; name: string; email: string; businesses: number }[]> {
  return withTenant(db(), { userId: actor.userId, groupId: actor.groupId, orgIds: [] }, async (tx) => q<{ id: string; name: string; email: string; businesses: number }>(tx, sql`
    SELECT u.id, u.name, u.email,
           (SELECT count(*)::int FROM memberships m WHERE m.user_id = u.id AND m.deactivated_at IS NULL) AS businesses
    FROM users u
    WHERE u.group_id = ${actor.groupId} AND u.group_role IS NULL AND u.disabled_at IS NULL
    ORDER BY lower(u.name) LIMIT 500`));
}

/** Human wording for audit actions on the activity timeline. */
export function activityLabel(action: string): string {
  const known: Record<string, string> = {
    'business.create': 'Business created', 'business.profile': 'Profile updated', 'business.compliance': 'Compliance settings changed',
    'business.slug': 'Web address changed', 'business.logo': 'Logo changed', 'business.archive': 'Business archived',
    'business.unarchive': 'Business unarchived', 'business.workflows_reviewed': 'Workflows reviewed',
    'campaign.start': 'Campaign started', 'contact.import': 'Contacts imported', 'mailbox.create': 'Mailbox added', 'mailbox.update': 'Mailbox updated',
    'domain.dns_check': 'DNS checked', 'domain.dns_settings': 'DNS settings changed', 'lead_owner.add': 'Lead owner added',
    'lead_owner.toggle': 'Lead owner switched on/off', 'workflow.toggle': 'Workflow switched on/off', 'workflow.settings': 'Workflow settings changed',
    'template.create': 'Template created', 'template.update': 'Template updated', 'user.invite': 'Person invited', 'user.role': 'Role changed',
    'deliverability.settings': 'Deliverability settings changed', 'inbound_form.create': 'Website form added',
  };
  return known[action] ?? action.replace(/[._]/g, ' ').replace(/^\w/, (c) => c.toUpperCase());
}
