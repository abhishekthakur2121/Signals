import 'server-only';
import { CURRENT_RULESET } from '@signal/engagement';
import { rowsOf, withTenant, type TenantContext, type Tx } from '@signal/db';
import { sql } from 'drizzle-orm';
import { db } from './db';
import { countCapped, decodeCursor, finishPage, keyset, likePattern, PAGE_SIZE, type Dir, type KeyKind } from './paging';

const RS = CURRENT_RULESET.version;
const q = async <R>(tx: Tx, query: ReturnType<typeof sql>) => rowsOf<R>(await tx.execute(query));
const ids = (ctx: TenantContext) => sql`ARRAY[${sql.join(ctx.orgIds.map((i) => sql`${i}::uuid`), sql`, `)}]::uuid[]`;

export interface Totals {
  sent: number; delivered: number; hard: number; soft: number;
  rawOpens: number; humanOpens: number; machineOpens: number;
  rawClicks: number; human: number; auto: number; unc: number; unknown: number;
  replies: number; unsubs: number; complaints: number; conv: number;
}

const TOTALS_SQL = sql`
  coalesce(sum(r.attempted),0)::int AS sent, coalesce(sum(r.accepted),0)::int AS delivered,
  coalesce(sum(r.hard_bounces),0)::int AS hard, coalesce(sum(r.soft_bounces),0)::int AS soft,
  coalesce(sum(r.raw_opens),0)::int AS "rawOpens", coalesce(sum(r.human_opens),0)::int AS "humanOpens",
  coalesce(sum(r.machine_opens),0)::int AS "machineOpens",
  coalesce(sum(r.raw_clicks),0)::int AS "rawClicks", coalesce(sum(r.human_clicks),0)::int AS human,
  coalesce(sum(r.automated_clicks),0)::int AS auto, coalesce(sum(r.uncertain_clicks),0)::int AS unc,
  coalesce(sum(r.unknown_clicks),0)::int AS unknown,
  coalesce(sum(r.replies),0)::int AS replies, coalesce(sum(r.unsubscribes),0)::int AS unsubs,
  coalesce(sum(r.complaints),0)::int AS complaints, coalesce(sum(r.conversions),0)::int AS conv`;

export interface BusinessRow extends Totals {
  id: string; slug: string; name: string; color: string; contacts: number; uniq: number; rawClickers: number; spark: number[];
}

export interface DomainRow {
  domain: string; orgId: string; spf: string; dkim: string; dmarc: string; tracking: string;
  reputation: string | null; bounceRate: number; complaintRate: number;
}

export interface AlertRow { id: string; orgId: string; severity: 'info' | 'warning' | 'critical'; title: string; target: string; action: string; createdAt: string }

export interface Overview {
  from: string; to: string;
  businesses: BusinessRow[];
  weeks: string[];
  trend: { rawOpen: number[]; humanOpen: number[]; rawClick: number[]; humanClick: number[] };
  domains: DomainRow[];
  alerts: AlertRow[];
}

/** Dashboard data for one business or the whole group. Every query runs under RLS. */
export async function getOverview(ctx: TenantContext, days = 30): Promise<Overview> {
  return withTenant(db(), ctx, async (tx) => {
    const [range] = await q<{ from: string; to: string }>(tx, sql`
      SELECT (current_date - ${days}::int)::text AS from, current_date::text AS to`);
    const from = range!.from;

    const biz = await q<Omit<BusinessRow, 'spark' | 'uniq' | 'rawClickers'>>(tx, sql`
      SELECT o.id, o.slug, o.name, o.color,
        (SELECT count(*)::int FROM contacts c WHERE c.organization_id = o.id AND c.status <> 'erased') AS contacts,
        ${TOTALS_SQL}
      FROM organizations o
      LEFT JOIN rollup_campaign_daily r
        ON r.organization_id = o.id AND r.ruleset_version = ${RS} AND r.day >= ${from}::date
      WHERE o.id = ANY(${ids(ctx)})
      GROUP BY o.id ORDER BY o.name`);

    // Click *rates* use distinct recipients/emails, so a scanner clicking every link counts once.
    const uniq = await q<{ org: string; n: number; raw: number }>(tx, sql`
      SELECT m.organization_id AS org,
        count(DISTINCT m.contact_id) FILTER (WHERE k.class = 'likely_human')::int AS n,
        count(DISTINCT m.id)::int AS raw
      FROM raw_events e
      JOIN messages m ON m.id = e.message_id
      LEFT JOIN event_classifications k ON k.event_id = e.id AND k.ruleset_version = ${RS}
      WHERE e.type = 'click' AND e.occurred_at >= ${from}::date
      GROUP BY m.organization_id`);

    const spark = await q<{ org: string; wk: string; n: number }>(tx, sql`
      SELECT organization_id AS org, date_trunc('week', day)::date::text AS wk, sum(attempted)::int AS n
      FROM rollup_campaign_daily
      WHERE ruleset_version = ${RS} AND day >= current_date - 84
      GROUP BY 1, 2`);

    const weekly = await q<{ wk: string; accepted: number; ro: number; ho: number; rc: number; hc: number }>(tx, sql`
      SELECT w.wk::date::text AS wk,
        coalesce(sum(r.accepted),0)::int AS accepted, coalesce(sum(r.raw_opens),0)::int AS ro,
        coalesce(sum(r.human_opens),0)::int AS ho,
        (SELECT count(DISTINCT e.message_id)::int FROM raw_events e
          WHERE e.type = 'click' AND date_trunc('week', e.occurred_at) = w.wk) AS rc,
        (SELECT count(DISTINCT e.message_id)::int FROM raw_events e
          JOIN event_classifications k ON k.event_id = e.id AND k.ruleset_version = ${RS}
          WHERE e.type = 'click' AND k.class = 'likely_human' AND date_trunc('week', e.occurred_at) = w.wk) AS hc
      FROM generate_series(date_trunc('week', current_date - 56), date_trunc('week', current_date), interval '1 week') w(wk)
      LEFT JOIN rollup_campaign_daily r
        ON date_trunc('week', r.day) = w.wk AND r.ruleset_version = ${RS}
      GROUP BY w.wk ORDER BY w.wk`);

    const domains = await q<DomainRow>(tx, sql`
      SELECT d.domain, d.organization_id AS "orgId", d.spf_status AS spf, d.dkim_status AS dkim,
        d.dmarc_status AS dmarc, d.tracking_status AS tracking, d.reputation,
        coalesce(round(100.0 * count(*) FILTER (WHERE m.bounce_type IS NOT NULL) / nullif(count(m.id) FILTER (WHERE m.status IN ('accepted','failed')), 0), 2), 0)::float AS "bounceRate",
        coalesce(round(100.0 * (SELECT count(*) FROM inbound_events i JOIN messages mm ON mm.id = i.message_id
            JOIN mailboxes x ON x.id = mm.mailbox_id WHERE x.domain_id = d.id AND i.type = 'complaint')
          / nullif(count(m.id) FILTER (WHERE m.status = 'accepted'), 0), 3), 0)::float AS "complaintRate"
      FROM sending_domains d
      LEFT JOIN mailboxes mb ON mb.domain_id = d.id
      LEFT JOIN messages m ON m.mailbox_id = mb.id AND m.created_at >= ${from}::date
      GROUP BY d.id ORDER BY d.domain`);

    const alerts = await q<AlertRow>(tx, sql`
      SELECT id, organization_id AS "orgId", severity, title, target, action, created_at::text AS "createdAt"
      FROM deliverability_alerts WHERE resolved_at IS NULL
      ORDER BY CASE severity WHEN 'critical' THEN 0 WHEN 'warning' THEN 1 ELSE 2 END, created_at DESC`);

    const weeks = weekly.map((w) => w.wk);
    const rate = (n: number, d: number) => (d ? Math.round((n / d) * 1000) / 10 : 0);
    return {
      from,
      to: range!.to,
      businesses: biz.map((b) => ({
        ...b,
        uniq: uniq.find((u) => u.org === b.id)?.n ?? 0,
        rawClickers: uniq.find((u) => u.org === b.id)?.raw ?? 0,
        spark: Array.from({ length: 12 }, (_, i) => {
          const d = new Date();
          d.setUTCDate(d.getUTCDate() - (11 - i) * 7);
          const day = (d.getUTCDay() + 6) % 7;
          d.setUTCDate(d.getUTCDate() - day);
          const wk = d.toISOString().slice(0, 10);
          return spark.find((s) => s.org === b.id && s.wk === wk)?.n ?? 0;
        }),
      })),
      weeks,
      trend: {
        rawOpen: weekly.map((w) => rate(w.ro, w.accepted)),
        humanOpen: weekly.map((w) => rate(w.ho, w.accepted)),
        rawClick: weekly.map((w) => rate(w.rc, w.accepted)),
        humanClick: weekly.map((w) => rate(w.hc, w.accepted)),
      },
      domains,
      alerts,
    };
  });
}

export interface CampaignListRow {
  id: string; orgId: string; name: string; status: string; recipients: number; delivered: number; human: number; rawClicks: number;
}

export const CAMPAIGN_STATUSES = ['draft', 'scheduled', 'sending', 'paused', 'completed', 'cancelled'] as const;
const CAMPAIGN_KEY: KeyKind[] = ['ts', 'uuid'];

/**
 * One page (50) of campaigns, newest first. The page is chosen first (keyset on
 * campaigns_org_created_id_idx), then recipients and rollup totals are summed for those 50 only.
 */
export async function listCampaigns(ctx: TenantContext, f: { q?: string; status?: string; cursor?: string; dir?: Dir } = {}, limit = PAGE_SIZE) {
  const search = likePattern(f.q);
  const status = f.status && (CAMPAIGN_STATUSES as readonly string[]).includes(f.status) ? f.status : null;
  const cursor = decodeCursor(f.cursor, CAMPAIGN_KEY);
  const dir: Dir = f.dir === 'prev' ? 'prev' : 'next';
  const ks = keyset([sql`c.created_at`, sql`c.id`], CAMPAIGN_KEY, cursor, dir);
  const where = sql`(${status}::text IS NULL OR c.status = ${status}) AND (${search}::text IS NULL OR c.name ILIKE ${search})`;
  const pageOrder = keyset([sql`p.created_at`, sql`p.id`], CAMPAIGN_KEY, cursor, dir).order;
  return withTenant(db(), ctx, async (tx) => {
    const fetched = await q<CampaignListRow & { k_ts: string }>(tx, sql`
      WITH p AS (
        SELECT c.id, c.organization_id, c.name, c.status, c.created_at FROM campaigns c
        WHERE ${where} AND ${ks.where} ORDER BY ${ks.order} LIMIT ${limit + 1}
      )
      SELECT p.id, p.organization_id AS "orgId", p.name, p.status, p.created_at::text AS k_ts,
        (SELECT count(*)::int FROM messages m WHERE m.organization_id = p.organization_id AND m.campaign_id = p.id) AS recipients,
        coalesce(r.delivered, 0)::int AS delivered, coalesce(r.human, 0)::int AS human, coalesce(r.raw, 0)::int AS "rawClicks"
      FROM p
      LEFT JOIN LATERAL (
        SELECT sum(accepted) AS delivered, sum(human_clicks) AS human, sum(raw_clicks) AS raw FROM rollup_campaign_daily r
        WHERE r.organization_id = p.organization_id AND r.campaign_id = p.id AND r.ruleset_version = ${RS}
      ) r ON TRUE
      ORDER BY ${pageOrder}`);
    const page = finishPage(fetched, limit, cursor, dir, (r) => [r.k_ts, r.id]);
    const total = await countCapped(tx, sql`FROM campaigns c WHERE ${where}`);
    return { ...page, rows: page.rows.map(({ k_ts: _k, ...r }) => r as CampaignListRow), total };
  });
}

/** Lightweight list for quick search. */
export async function listCampaignNames(ctx: TenantContext): Promise<{ id: string; orgId: string; name: string }[]> {
  return withTenant(db(), ctx, (tx) => q<{ id: string; orgId: string; name: string }>(tx, sql`
    SELECT id, organization_id AS "orgId", name FROM campaigns ORDER BY created_at DESC LIMIT 500`));
}

export interface CampaignReport {
  id: string; orgId: string; name: string; status: string; domain: string | null; mailbox: string | null;
  template: string | null; startedAt: string | null; completedAt: string | null;
  recipients: number; blocked: number; totals: Totals; uniqHuman: number;
  links: { id: string; label: string; url: string; honeypot: boolean; raw: number; human: number; uniq: number; autoPct: number; first: number; repeat: number }[];
  timeline: { h: string; a: number; u: number; h2: number }[];
}

const BUCKETS = [0, 1, 2, 3, 4, 6, 8, 12, 18, 24, 36, 48, 72];

export async function getCampaignReport(ctx: TenantContext, campaignId: string): Promise<CampaignReport | null> {
  return withTenant(db(), ctx, async (tx) => {
    const [c] = await q<Omit<CampaignReport, 'recipients' | 'blocked' | 'totals' | 'uniqHuman' | 'links' | 'timeline'>>(tx, sql`
      SELECT c.id, c.organization_id AS "orgId", c.name, c.status, d.domain, mb.address AS mailbox,
        t.name || ' · v' || t.version || ' (' || t.format || ')' AS template,
        c.started_at::text AS "startedAt", c.completed_at::text AS "completedAt"
      FROM campaigns c
      LEFT JOIN sending_domains d ON d.id = c.domain_id
      LEFT JOIN mailboxes mb ON mb.id = c.mailbox_id
      LEFT JOIN templates t ON t.id = c.template_id
      WHERE c.id = ${campaignId}`);
    if (!c) return null;

    const [counts] = await q<{ recipients: number; blocked: number }>(tx, sql`
      SELECT count(*)::int AS recipients, count(*) FILTER (WHERE status = 'blocked')::int AS blocked
      FROM messages WHERE campaign_id = ${campaignId}`);
    const [totals] = await q<Totals>(tx, sql`
      SELECT ${TOTALS_SQL} FROM rollup_campaign_daily r
      WHERE r.campaign_id = ${campaignId} AND r.ruleset_version = ${RS}`);

    const clickBase = sql`
      FROM raw_events e
      JOIN messages m ON m.id = e.message_id
      LEFT JOIN event_classifications k ON k.event_id = e.id AND k.ruleset_version = ${RS}
      WHERE m.campaign_id = ${campaignId} AND e.type = 'click'`;

    const [uniq] = await q<{ n: number }>(tx, sql`
      SELECT count(DISTINCT m.contact_id)::int AS n ${clickBase} AND k.class = 'likely_human'`);

    const links = await q<CampaignReport['links'][number]>(tx, sql`
      WITH hc AS (
        SELECT e.link_id, m.contact_id, e.occurred_at,
          row_number() OVER (PARTITION BY e.link_id, m.contact_id ORDER BY e.occurred_at) AS nth
        ${clickBase} AND k.class = 'likely_human'
      )
      SELECT l.id, l.label, l.url, l.is_honeypot AS honeypot,
        (SELECT count(*)::int FROM raw_events e WHERE e.link_id = l.id) AS raw,
        (SELECT count(*)::int FROM hc WHERE hc.link_id = l.id) AS human,
        (SELECT count(DISTINCT contact_id)::int FROM hc WHERE hc.link_id = l.id) AS uniq,
        coalesce((SELECT round(100.0 * count(*) FILTER (WHERE k.class = 'known_automated') / nullif(count(*), 0))::int
           FROM raw_events e LEFT JOIN event_classifications k ON k.event_id = e.id AND k.ruleset_version = ${RS}
           WHERE e.link_id = l.id), 0) AS "autoPct",
        (SELECT count(*)::int FROM hc WHERE hc.link_id = l.id AND nth = 1) AS first,
        (SELECT count(*)::int FROM hc WHERE hc.link_id = l.id AND nth > 1) AS repeat
      FROM links l WHERE l.campaign_id = ${campaignId}
      ORDER BY l.is_honeypot, raw DESC`);

    const tl = await q<{ b: number; cls: string | null; n: number }>(tx, sql`
      SELECT width_bucket(extract(epoch FROM e.occurred_at - m.accepted_at) / 3600.0,
               ARRAY[${sql.join(BUCKETS.slice(1).map((b) => sql`${b}::float`), sql`, `)}]::float[]) AS b,
             k.class AS cls, count(*)::int AS n
      ${clickBase} AND m.accepted_at IS NOT NULL
      GROUP BY 1, 2`);
    const timeline = BUCKETS.map((h, i) => {
      const of = (pred: (c: string | null) => boolean) =>
        tl.filter((r) => Number(r.b) === i && pred(r.cls)).reduce((s, r) => s + r.n, 0);
      return {
        h: i === BUCKETS.length - 1 ? `${h}+` : String(h),
        a: of((x) => x === 'known_automated'),
        u: of((x) => x === 'uncertain' || x === 'unknown' || x === null),
        h2: of((x) => x === 'likely_human'),
      };
    });

    return { ...c, recipients: counts!.recipients, blocked: counts!.blocked, totals: totals!, uniqHuman: uniq?.n ?? 0, links, timeline };
  });
}

export interface RecipientEvent {
  id: string; email: string; company: string | null; type: string; link: string | null;
  cls: string | null; conf: number | null; sinceDelivery: number | null; asnOrg: string | null; occurredAt: string;
}

/** Individual-level activity. Callers must check 'view_recipients' and audit the access. */
export async function getRecipientEvents(tx: Tx, campaignId: string, limit = 200): Promise<RecipientEvent[]> {
  return q<RecipientEvent>(tx, sql`
    SELECT e.id, c.email, c.company, e.type, l.label AS link, k.class AS cls, k.confidence::float AS conf,
      extract(epoch FROM e.occurred_at - m.accepted_at)::int AS "sinceDelivery", e.asn_org AS "asnOrg",
      e.occurred_at::text AS "occurredAt"
    FROM raw_events e
    JOIN messages m ON m.id = e.message_id
    JOIN contacts c ON c.id = m.contact_id
    LEFT JOIN links l ON l.id = e.link_id
    LEFT JOIN event_classifications k ON k.event_id = e.id AND k.ruleset_version = ${RS}
    WHERE m.campaign_id = ${campaignId} AND e.type = 'click'
    ORDER BY (k.class = 'likely_human') DESC NULLS LAST, e.occurred_at DESC
    LIMIT ${limit}`);
}

export interface EventDetail {
  id: string; orgId: string; type: string; occurredAt: string; ip: string | null; userAgent: string | null;
  httpMethod: string; asnOrg: string | null; email: string; company: string | null; link: string | null;
  campaign: string | null; sinceDelivery: number | null;
  history: { version: number; cls: string; conf: number | null; reasons: { rule: string; weight: number | null; detail: string }[]; classifiedAt: string; current: boolean }[];
}

export async function getEventDetail(tx: Tx, eventId: string): Promise<EventDetail | null> {
  const [e] = await q<Omit<EventDetail, 'history'>>(tx, sql`
    SELECT e.id, e.organization_id AS "orgId", e.type, e.occurred_at::text AS "occurredAt", host(e.ip) AS ip,
      e.user_agent AS "userAgent", e.http_method AS "httpMethod", e.asn_org AS "asnOrg", c.email, c.company,
      l.label AS link, cp.name AS campaign,
      extract(epoch FROM e.occurred_at - m.accepted_at)::int AS "sinceDelivery"
    FROM raw_events e
    JOIN messages m ON m.id = e.message_id
    JOIN contacts c ON c.id = m.contact_id
    LEFT JOIN links l ON l.id = e.link_id
    LEFT JOIN campaigns cp ON cp.id = m.campaign_id
    WHERE e.id = ${eventId}`);
  if (!e) return null;
  const history = await q<EventDetail['history'][number]>(tx, sql`
    SELECT k.ruleset_version AS version, k.class AS cls, k.confidence::float AS conf, k.reasons,
      k.classified_at::text AS "classifiedAt", r.is_current AS current
    FROM event_classifications k JOIN engagement_rulesets r ON r.version = k.ruleset_version
    WHERE k.event_id = ${eventId} ORDER BY k.ruleset_version DESC`);
  return { ...e, history: history.map((h) => ({ ...h, reasons: typeof h.reasons === 'string' ? JSON.parse(h.reasons) : h.reasons })) };
}

/** Open deliverability alerts across every business the actor can access (for the bell). */
export async function getOpenAlerts(ctx: TenantContext): Promise<AlertRow[]> {
  if (ctx.orgIds.length === 0) return [];
  return withTenant(db(), ctx, (tx) => q<AlertRow>(tx, sql`
    SELECT id, organization_id AS "orgId", severity, title, target, action, created_at::text AS "createdAt"
    FROM deliverability_alerts WHERE resolved_at IS NULL
    ORDER BY CASE severity WHEN 'critical' THEN 0 WHEN 'warning' THEN 1 ELSE 2 END, created_at DESC`));
}
