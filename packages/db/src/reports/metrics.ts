import { sql, type SQL } from 'drizzle-orm';
import { rowsOf, type Tx } from '../tenant';
import { ZERO_COUNTS, type Dimension, type MetricCounts, type ReportFilters } from './config';
import { addDays, type DateRange, type TimeUnit } from './range';

/**
 * Report queries. Every function runs inside the caller's withTenant() transaction, so Row Level
 * Security limits rows to the businesses in scope; filters only narrow further.
 *
 * Index use (see migrations/0008_performance.sql and 0011_reports.sql):
 *   cohort of emails sent      messages_org_created_idx (organization_id, created_at)
 *   their tracking events      raw_events_message_idx (organization_id, message_id, occurred_at),
 *                              event_classifications primary key (event_id, ruleset_version)
 *   their replies/bounces      inbound_message_idx (organization_id, message_id, type)
 *   leads / owners             leads_org_created_idx, leads_org_assigned_idx, lead_activities_org_kind_at_idx
 *   events by date             raw_events_org_time_idx, inbound_org_type_time_idx
 */

const q = async <R>(tx: Tx, query: SQL) => rowsOf<R>(await tx.execute(query));
/** Start of a UTC day as timestamptz (independent of the session time zone). */
const utc = (day: string) => sql`(${day}::date::timestamp AT TIME ZONE 'UTC')`;
const startOf = (r: DateRange) => utc(r.from);
const endOf = (r: DateRange) => utc(addDays(r.to, 1));

export type AggRow = MetricCounts & { key: string; label: string; color: string | null };

/** WHERE conditions on the message cohort `m` from the report filters. */
function messageFilters(f: ReportFilters): SQL {
  const parts: SQL[] = [];
  if (f.orgId) parts.push(sql`m.organization_id = ${f.orgId}`);
  if (f.campaignId) parts.push(sql`m.campaign_id = ${f.campaignId}`);
  if (f.mailboxId) parts.push(sql`m.mailbox_id = ${f.mailboxId}`);
  if (f.tag) parts.push(sql`EXISTS (SELECT 1 FROM contacts tc WHERE tc.organization_id = m.organization_id AND tc.id = m.contact_id AND tc.tags @> ARRAY[${f.tag}]::text[])`);
  if (f.ownerId) parts.push(sql`EXISTS (SELECT 1 FROM leads tl WHERE tl.organization_id = m.organization_id AND tl.contact_id = m.contact_id AND tl.owner_id = ${f.ownerId})`);
  return parts.length ? sql` AND ${sql.join(parts, sql` AND `)}` : sql``;
}

/**
 * The cohort: emails sent in the range (handed to the mail server; queued and blocked excluded),
 * their genuine/bot engagement (events on or after the range start, which also prunes raw_events
 * partitions) and their replies, unsubscribes and complaints.
 */
function cohort(r: DateRange, f: ReportFilters, rs: number, extra: SQL = sql``): SQL {
  return sql`
    m AS (
      SELECT m.id, m.organization_id, m.campaign_id, m.mailbox_id, m.contact_id, m.created_at, m.accepted_at,
             m.bounce_type, m.ab_variant, m.kind, m.workflow_id
      FROM messages m
      WHERE m.created_at >= ${startOf(r)} AND m.created_at < ${endOf(r)}
        AND m.status NOT IN ('queued', 'blocked')${messageFilters(f)}${extra}
    ),
    ev AS (
      SELECT e.message_id,
        bool_or(e.type = 'click' AND k.class = 'likely_human') AS gclick,
        bool_or(e.type = 'open' AND k.class = 'likely_human') AS gopen,
        count(*) FILTER (WHERE e.type = 'click' AND k.class = 'likely_human')::int AS gclick_n,
        count(*) FILTER (WHERE e.type = 'click' AND k.class = 'known_automated')::int AS bot_n,
        count(*) FILTER (WHERE e.type = 'click' AND (k.class IS NULL OR k.class IN ('uncertain', 'unknown')))::int AS unc_n
      FROM m
      JOIN raw_events e ON e.organization_id = m.organization_id AND e.message_id = m.id AND e.occurred_at >= ${startOf(r)}
      LEFT JOIN event_classifications k ON k.event_id = e.id AND k.ruleset_version = ${rs}
      GROUP BY e.message_id
    ),
    ib AS (
      SELECT i.message_id,
        bool_or(i.type = 'reply') AS rep, bool_or(i.type = 'unsubscribe') AS uns, bool_or(i.type = 'complaint') AS cmp
      FROM m JOIN inbound_events i ON i.organization_id = m.organization_id AND i.message_id = m.id
      WHERE i.type IN ('reply', 'unsubscribe', 'complaint')
      GROUP BY i.message_id
    )`;
}

const COUNTS = sql`
  count(*)::int AS sent,
  count(m.accepted_at)::int AS delivered,
  count(*) FILTER (WHERE m.bounce_type IS NOT NULL)::int AS bounces,
  count(*) FILTER (WHERE m.bounce_type = 'hard')::int AS "hardBounces",
  count(*) FILTER (WHERE ev.gclick)::int AS "genuineClicks",
  coalesce(sum(ev.gclick_n), 0)::int AS "genuineClickEvents",
  count(m.accepted_at) FILTER (WHERE o.open_tracking_enabled)::int AS "deliveredOpenTracked",
  count(*) FILTER (WHERE ev.gopen AND o.open_tracking_enabled)::int AS "genuineOpens",
  coalesce(sum(ev.bot_n), 0)::int AS "botClicks",
  coalesce(sum(ev.unc_n), 0)::int AS "uncertainClicks",
  count(*) FILTER (WHERE ib.rep)::int AS replies,
  count(*) FILTER (WHERE ib.uns)::int AS unsubscribes,
  count(*) FILTER (WHERE ib.cmp)::int AS complaints,
  count(DISTINCT m.contact_id) FILTER (WHERE l.status IN ('new', 'contacted', 'qualified', 'won', 'lost'))::int AS leads,
  count(DISTINCT m.contact_id) FILTER (WHERE l.status IN ('qualified', 'won'))::int AS qualified,
  count(DISTINCT m.contact_id) FILTER (WHERE l.status = 'won')::int AS won`;

const COHORT_JOINS = sql`
  JOIN organizations o ON o.id = m.organization_id
  LEFT JOIN ev ON ev.message_id = m.id
  LEFT JOIN ib ON ib.message_id = m.id
  LEFT JOIN leads l ON l.organization_id = m.organization_id AND l.contact_id = m.contact_id`;

/** A grouping: either a report dimension, the total, or "has tag X vs everyone else". */
export type Grouping = Dimension | 'total' | { tagSplit: string };

function grouping(g: Grouping): { key: SQL; label: SQL; color: SQL; joins: SQL } {
  const none = sql``;
  if (typeof g === 'object') {
    return {
      key: sql`CASE WHEN c.tags @> ARRAY[${g.tagSplit}]::text[] THEN 'tagged' ELSE 'others' END`,
      label: sql`CASE WHEN c.tags @> ARRAY[${g.tagSplit}]::text[] THEN ${`Tagged “${g.tagSplit}”`} ELSE 'Everyone else' END`,
      color: sql`NULL::text`,
      joins: sql`JOIN contacts c ON c.organization_id = m.organization_id AND c.id = m.contact_id`,
    };
  }
  switch (g) {
    case 'total': return { key: sql`'total'`, label: sql`'Total'`, color: sql`NULL::text`, joins: none };
    case 'day': case 'week': case 'month': {
      const k = sql`to_char(date_trunc(${g}, m.created_at AT TIME ZONE 'UTC'), 'YYYY-MM-DD')`;
      return { key: k, label: k, color: sql`NULL::text`, joins: none };
    }
    case 'campaign': return {
      key: sql`coalesce(m.campaign_id::text, 'none')`, label: sql`coalesce(cp.name, 'No campaign')`, color: sql`o.color`,
      joins: sql`LEFT JOIN campaigns cp ON cp.organization_id = m.organization_id AND cp.id = m.campaign_id`,
    };
    case 'mailbox': return {
      key: sql`coalesce(m.mailbox_id::text, 'none')`, label: sql`coalesce(mb.address, 'No mailbox')`, color: sql`o.color`,
      joins: sql`LEFT JOIN mailboxes mb ON mb.organization_id = m.organization_id AND mb.id = m.mailbox_id`,
    };
    case 'tag': return {
      key: sql`tg.tag`, label: sql`tg.tag`, color: sql`NULL::text`,
      joins: sql`JOIN contacts c ON c.organization_id = m.organization_id AND c.id = m.contact_id
        CROSS JOIN LATERAL unnest(CASE WHEN cardinality(c.tags) = 0 THEN ARRAY['(no tag)'] ELSE c.tags END) AS tg(tag)`,
    };
    case 'owner': return {
      key: sql`coalesce(l.owner_id::text, 'none')`, label: sql`coalesce(lo.name, 'No owner')`, color: sql`o.color`,
      joins: sql`LEFT JOIN lead_owners lo ON lo.organization_id = l.organization_id AND lo.id = l.owner_id`,
    };
    case 'business': return { key: sql`o.id::text`, label: sql`o.name`, color: sql`o.color`, joins: none };
    case 'timezone': {
      const tz = sql`coalesce(c.timezone, ds.timezone, 'Europe/London')`;
      return {
        key: tz, label: tz, color: sql`NULL::text`,
        joins: sql`JOIN contacts c ON c.organization_id = m.organization_id AND c.id = m.contact_id
          LEFT JOIN deliverability_settings ds ON ds.organization_id = m.organization_id`,
      };
    }
  }
}

/** Metric counters per group over the cohort of emails sent in `r`. */
export async function aggregate(tx: Tx, r: DateRange, g: Grouping, f: ReportFilters, rs: number, limit = 500): Promise<AggRow[]> {
  const d = grouping(g);
  const rows = await q<AggRow>(tx, sql`
    WITH ${cohort(r, f, rs)}
    SELECT ${d.key} AS key, ${d.label} AS label, ${d.color} AS color, ${COUNTS}
    FROM m ${COHORT_JOINS} ${d.joins}
    GROUP BY 1, 2, 3
    ORDER BY sent DESC, label
    LIMIT ${limit}`);
  return rows.map(normalize);
}

/** Totals over the cohort (one row, zeros when nothing was sent). */
export async function totals(tx: Tx, r: DateRange, f: ReportFilters, rs: number): Promise<MetricCounts> {
  const [row] = await aggregate(tx, r, 'total', f, rs);
  return row ? strip(row) : { ...ZERO_COUNTS };
}

const strip = ({ key: _k, label: _l, color: _c, ...c }: AggRow): MetricCounts => c;
function normalize(r: AggRow): AggRow {
  const out = { ...r } as Record<string, unknown>;
  for (const k of Object.keys(ZERO_COUNTS)) out[k] = Number(out[k] ?? 0);
  out.key = String(r.key);
  out.label = String(r.label);
  return out as unknown as AggRow;
}

/** How many businesses in scope have open tracking on (opens are only reported for those). */
export async function openTracking(tx: Tx, f: ReportFilters): Promise<{ on: number; total: number }> {
  const [r] = await q<{ on: number; total: number }>(tx, sql`
    SELECT count(*) FILTER (WHERE open_tracking_enabled)::int AS on, count(*)::int AS total
    FROM organizations WHERE ${f.orgId ? sql`id = ${f.orgId}` : sql`TRUE`}`);
  return { on: Number(r?.on ?? 0), total: Number(r?.total ?? 0) };
}

// ───────────────────────── funnel ─────────────────────────

export interface FunnelCounts { delivered: number; clicked: number; replied: number; lead: number; qualified: number; won: number; inboundLeads: number }

/**
 * Recipients (not emails) of the cohort: delivered → genuine click → reply → lead → qualified → won.
 * Each stage is counted among delivered recipients; a reply without a click still counts as a reply.
 * Website-form (inbound) leads never received the email and are reported separately.
 */
export async function funnel(tx: Tx, r: DateRange, f: ReportFilters, rs: number): Promise<FunnelCounts> {
  const [row] = await q<FunnelCounts>(tx, sql`
    WITH ${cohort(r, f, rs)},
    per AS (
      SELECT m.organization_id, m.contact_id, bool_or(m.accepted_at IS NOT NULL) AS d,
             bool_or(coalesce(ev.gclick, false)) AS g, bool_or(coalesce(ib.rep, false)) AS rep
      FROM m LEFT JOIN ev ON ev.message_id = m.id LEFT JOIN ib ON ib.message_id = m.id
      GROUP BY 1, 2
    )
    SELECT count(*) FILTER (WHERE d)::int AS delivered,
      count(*) FILTER (WHERE d AND g)::int AS clicked,
      count(*) FILTER (WHERE d AND rep)::int AS replied,
      count(*) FILTER (WHERE d AND l.status IN ('new', 'contacted', 'qualified', 'won', 'lost'))::int AS lead,
      count(*) FILTER (WHERE d AND l.status IN ('qualified', 'won'))::int AS qualified,
      count(*) FILTER (WHERE d AND l.status = 'won')::int AS won,
      (SELECT count(*)::int FROM leads il WHERE il.source = 'inbound' AND il.created_at >= ${startOf(r)} AND il.created_at < ${endOf(r)}
         ${f.orgId ? sql`AND il.organization_id = ${f.orgId}` : sql``}) AS "inboundLeads"
    FROM per LEFT JOIN leads l ON l.organization_id = per.organization_id AND l.contact_id = per.contact_id`);
  const z = { delivered: 0, clicked: 0, replied: 0, lead: 0, qualified: 0, won: 0, inboundLeads: 0 };
  return row ? (Object.fromEntries(Object.keys(z).map((k) => [k, Number((row as unknown as Record<string, number>)[k] ?? 0)])) as unknown as FunnelCounts) : z;
}

// ───────────────────────── campaigns ─────────────────────────

export interface CampaignRow extends AggRow {
  orgId: string; status: string; startedAt: string | null;
  variants: { variant: number; subject: string; sent: number; delivered: number; genuineClicks: number; replies: number; winner: boolean }[];
}

/** Every campaign with emails sent in the range, with A/B subject results where the campaign had a test. */
export async function campaignComparison(tx: Tx, r: DateRange, f: ReportFilters, rs: number): Promise<CampaignRow[]> {
  const rows = await aggregate(tx, r, 'campaign', f, rs, 1000);
  const ids = rows.map((x) => x.key).filter((k) => k !== 'none');
  if (ids.length === 0) return rows.map((x) => ({ ...x, orgId: '', status: '—', startedAt: null, variants: [] }));
  const idArr = sql`ARRAY[${sql.join(ids.map((i) => sql`${i}::uuid`), sql`, `)}]::uuid[]`;
  const meta = await q<{ id: string; org: string; status: string; started: string | null; subjects: string[] | string | null; winner: number | null }>(tx, sql`
    SELECT id, organization_id AS org, status, started_at::text AS started, subject_variants AS subjects, ab_winner AS winner
    FROM campaigns WHERE id = ANY(${idArr})`);
  const variants = await q<{ cid: string; v: number; sent: number; delivered: number; gc: number; rep: number }>(tx, sql`
    WITH ${cohort(r, f, rs, sql` AND m.ab_variant IS NOT NULL AND m.campaign_id = ANY(${idArr})`)}
    SELECT m.campaign_id AS cid, m.ab_variant AS v, count(*)::int AS sent, count(m.accepted_at)::int AS delivered,
      count(*) FILTER (WHERE ev.gclick)::int AS gc, count(*) FILTER (WHERE ib.rep)::int AS rep
    FROM m LEFT JOIN ev ON ev.message_id = m.id LEFT JOIN ib ON ib.message_id = m.id
    GROUP BY 1, 2 ORDER BY 1, 2`);
  return rows.map((x) => {
    const c = meta.find((mm) => mm.id === x.key);
    const subjects = pgTextArray(c?.subjects ?? null);
    return {
      ...x, orgId: c?.org ?? '', status: c?.status ?? '—', startedAt: c?.started ?? null,
      variants: variants.filter((v) => v.cid === x.key).map((v) => ({
        variant: Number(v.v), subject: subjects[Number(v.v)] ?? `Variant ${String.fromCharCode(65 + Number(v.v))}`,
        sent: Number(v.sent), delivered: Number(v.delivered), genuineClicks: Number(v.gc), replies: Number(v.rep),
        winner: c?.winner != null && Number(c.winner) === Number(v.v),
      })),
    };
  });
}

/** Drivers return text[] as a JS array or as '{a,"b c"}'. */
export function pgTextArray(v: string[] | string | null): string[] {
  if (!v) return [];
  if (Array.isArray(v)) return v;
  const out: string[] = [];
  const re = /"((?:[^"\\]|\\.)*)"|([^,{}]+)/g;
  for (const m of v.replace(/^\{|\}$/g, '').matchAll(re)) out.push(m[1] != null ? m[1].replace(/\\(.)/g, '$1') : m[2]!);
  return out;
}

// ───────────────────────── leads & owners ─────────────────────────

export interface LeadsReport {
  created: number; won: number; medianResponseHours: number | null;
  bySource: { source: string; n: number }[];
  byStatus: { status: string; n: number }[];
  owners: { id: string; orgId: string; name: string; active: boolean; assigned: number; contacted: number; qualified: number; won: number; open: number; medianResponseHours: number | null }[];
  aging: { bucket: string; new: number; contacted: number; qualified: number }[];
}

export const AGING_BUCKETS = ['0–2 days', '3–7 days', '8–14 days', '15–30 days', 'Over 30 days'] as const;

/**
 * Leads created/assigned/won in the range and the owner leaderboard. Response time = hours from
 * assignment to the owner's first status change. "Warming up" (engaged) contacts are not leads yet.
 * Aging is a snapshot of open leads now.
 */
export async function leadsReport(tx: Tx, r: DateRange, f: ReportFilters): Promise<LeadsReport> {
  const org = (col: SQL) => (f.orgId ? sql`AND ${col} = ${f.orgId}` : sql``);
  const own = (col: SQL) => (f.ownerId ? sql`AND ${col} = ${f.ownerId}` : sql``);
  const inRange = (col: SQL) => sql`${col} >= ${startOf(r)} AND ${col} < ${endOf(r)}`;
  const [k] = await q<{ created: number; won: number; resp: number | null }>(tx, sql`
    SELECT
      (SELECT count(*)::int FROM leads l WHERE ${inRange(sql`l.created_at`)} AND l.status <> 'engaged' ${org(sql`l.organization_id`)} ${own(sql`l.owner_id`)}) AS created,
      (SELECT count(DISTINCT a.lead_id)::int FROM lead_activities a JOIN leads l ON l.organization_id = a.organization_id AND l.id = a.lead_id
         WHERE a.kind = 'status' AND a.detail->>'to' = 'won' AND ${inRange(sql`a.at`)} ${org(sql`a.organization_id`)} ${own(sql`l.owner_id`)}) AS won,
      (SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY x.h) FROM (
         SELECT extract(epoch FROM min(a.at) - l.assigned_at) / 3600.0 AS h
         FROM leads l JOIN lead_activities a ON a.organization_id = l.organization_id AND a.lead_id = l.id AND a.kind = 'status' AND a.at >= l.assigned_at
         WHERE l.assigned_at IS NOT NULL AND ${inRange(sql`l.assigned_at`)} ${org(sql`l.organization_id`)} ${own(sql`l.owner_id`)}
         GROUP BY l.id, l.assigned_at) x) AS resp`);
  const bySource = await q<{ source: string; n: number }>(tx, sql`
    SELECT source, count(*)::int AS n FROM leads l
    WHERE ${inRange(sql`l.created_at`)} AND l.status <> 'engaged' ${org(sql`l.organization_id`)} ${own(sql`l.owner_id`)}
    GROUP BY source ORDER BY n DESC`);
  const byStatus = await q<{ status: string; n: number }>(tx, sql`
    SELECT status, count(*)::int AS n FROM leads l
    WHERE ${inRange(sql`l.created_at`)} ${org(sql`l.organization_id`)} ${own(sql`l.owner_id`)}
    GROUP BY status`);
  const owners = await q<LeadsReport['owners'][number]>(tx, sql`
    SELECT o.id, o.organization_id AS "orgId", o.name, o.active,
      count(l.id) FILTER (WHERE ${inRange(sql`l.assigned_at`)})::int AS assigned,
      count(l.id) FILTER (WHERE ${inRange(sql`l.assigned_at`)} AND l.status IN ('contacted', 'qualified', 'won', 'lost'))::int AS contacted,
      count(l.id) FILTER (WHERE ${inRange(sql`l.assigned_at`)} AND l.status IN ('qualified', 'won'))::int AS qualified,
      count(l.id) FILTER (WHERE ${inRange(sql`l.assigned_at`)} AND l.status = 'won')::int AS won,
      count(l.id) FILTER (WHERE l.status IN ('new', 'contacted', 'qualified'))::int AS open,
      percentile_cont(0.5) WITHIN GROUP (ORDER BY fr.h) AS "medianResponseHours"
    FROM lead_owners o
    LEFT JOIN leads l ON l.organization_id = o.organization_id AND l.owner_id = o.id
    LEFT JOIN LATERAL (
      SELECT extract(epoch FROM min(a.at) - l.assigned_at) / 3600.0 AS h FROM lead_activities a
      WHERE a.organization_id = l.organization_id AND a.lead_id = l.id AND a.kind = 'status' AND a.at >= l.assigned_at
      HAVING ${inRange(sql`l.assigned_at`)} AND min(a.at) IS NOT NULL
    ) fr ON TRUE
    WHERE TRUE ${org(sql`o.organization_id`)} ${own(sql`o.id`)}
    GROUP BY o.id
    ORDER BY won DESC, assigned DESC, o.name`);
  const aging = await q<{ b: number; status: string; n: number }>(tx, sql`
    SELECT width_bucket(extract(epoch FROM now() - coalesce(l.assigned_at, l.created_at)) / 86400.0, ARRAY[3, 8, 15, 31]::float8[]) AS b,
      l.status, count(*)::int AS n
    FROM leads l WHERE l.status IN ('new', 'contacted', 'qualified') ${org(sql`l.organization_id`)} ${own(sql`l.owner_id`)}
    GROUP BY 1, 2`);
  const num = (v: unknown) => (v == null ? null : Math.round(Number(v) * 10) / 10);
  return {
    created: Number(k?.created ?? 0), won: Number(k?.won ?? 0), medianResponseHours: num(k?.resp),
    bySource: bySource.map((x) => ({ source: x.source, n: Number(x.n) })),
    byStatus: byStatus.map((x) => ({ status: x.status, n: Number(x.n) })),
    owners: owners.map((o) => ({
      ...o, assigned: Number(o.assigned), contacted: Number(o.contacted), qualified: Number(o.qualified), won: Number(o.won),
      open: Number(o.open), medianResponseHours: num(o.medianResponseHours),
    })),
    aging: AGING_BUCKETS.map((bucket, i) => {
      const of = (s: string) => aging.filter((a) => Number(a.b) === i && a.status === s).reduce((t, a) => t + Number(a.n), 0);
      return { bucket, new: of('new'), contacted: of('contacted'), qualified: of('qualified') };
    }),
  };
}

// ───────────────────────── audience ─────────────────────────

export interface AudienceReport {
  startContacts: number; added: number; unsubscribed: number;
  byStatus: { status: string; n: number }[];
  growth: { key: string; added: number; unsubscribes: number }[];
}

/** Contact growth and unsubscribes over time (contacts_org_created_idx, inbound_org_type_time_idx). */
export async function audienceReport(tx: Tx, r: DateRange, unit: TimeUnit, f: ReportFilters): Promise<AudienceReport> {
  const org = (col: SQL) => (f.orgId ? sql`AND ${col} = ${f.orgId}` : sql``);
  const tag = f.tag ? sql`AND c.tags @> ARRAY[${f.tag}]::text[]` : sql``;
  const [k] = await q<{ start: number; added: number; uns: number }>(tx, sql`
    SELECT
      (SELECT count(*)::int FROM contacts c WHERE c.created_at < ${startOf(r)} AND c.status <> 'erased' ${org(sql`c.organization_id`)} ${tag}) AS start,
      (SELECT count(*)::int FROM contacts c WHERE c.created_at >= ${startOf(r)} AND c.created_at < ${endOf(r)} AND c.status <> 'erased' ${org(sql`c.organization_id`)} ${tag}) AS added,
      (SELECT count(*)::int FROM inbound_events i WHERE i.type = 'unsubscribe' AND i.occurred_at >= ${startOf(r)} AND i.occurred_at < ${endOf(r)} ${org(sql`i.organization_id`)}) AS uns`);
  const byStatus = await q<{ status: string; n: number }>(tx, sql`
    SELECT c.status, count(*)::int AS n FROM contacts c WHERE c.status <> 'erased' ${org(sql`c.organization_id`)} ${tag} GROUP BY 1 ORDER BY n DESC`);
  const growth = await q<{ key: string; added: number; unsubscribes: number }>(tx, sql`
    SELECT key, sum(a)::int AS added, sum(u)::int AS unsubscribes FROM (
      SELECT to_char(date_trunc(${unit}, c.created_at AT TIME ZONE 'UTC'), 'YYYY-MM-DD') AS key, 1 AS a, 0 AS u
      FROM contacts c WHERE c.created_at >= ${startOf(r)} AND c.created_at < ${endOf(r)} AND c.status <> 'erased' ${org(sql`c.organization_id`)} ${tag}
      UNION ALL
      SELECT to_char(date_trunc(${unit}, i.occurred_at AT TIME ZONE 'UTC'), 'YYYY-MM-DD'), 0, 1
      FROM inbound_events i WHERE i.type = 'unsubscribe' AND i.occurred_at >= ${startOf(r)} AND i.occurred_at < ${endOf(r)} ${org(sql`i.organization_id`)}
    ) x GROUP BY key ORDER BY key`);
  return {
    startContacts: Number(k?.start ?? 0), added: Number(k?.added ?? 0), unsubscribed: Number(k?.uns ?? 0),
    byStatus: byStatus.map((x) => ({ status: x.status, n: Number(x.n) })),
    growth: growth.map((g) => ({ key: g.key, added: Number(g.added), unsubscribes: Number(g.unsubscribes) })),
  };
}

// ───────────────────────── best send time ─────────────────────────

export interface HeatCell { dow: number; hour: number; clicks: number; replies: number }

/**
 * Genuine clicks and human replies in the range by weekday (ISO 1 = Monday) and hour, in each
 * recipient's local time (contact time zone, else the business default, else Europe/London;
 * unknown zone names fall back to UTC). Bot clicks are excluded.
 */
export async function sendTimeHeatmap(tx: Tx, r: DateRange, f: ReportFilters, rs: number): Promise<HeatCell[]> {
  const mf = messageFilters(f);
  const rows = await q<HeatCell>(tx, sql`
    WITH x AS (
      SELECT e.occurred_at AS at, m.organization_id, m.contact_id, 1 AS clk, 0 AS rep
      FROM raw_events e
      JOIN event_classifications k ON k.event_id = e.id AND k.ruleset_version = ${rs} AND k.class = 'likely_human'
      JOIN messages m ON m.organization_id = e.organization_id AND m.id = e.message_id
      WHERE e.type = 'click' AND e.occurred_at >= ${startOf(r)} AND e.occurred_at < ${endOf(r)}${mf}
      UNION ALL
      SELECT i.occurred_at, m.organization_id, m.contact_id, 0, 1
      FROM inbound_events i JOIN messages m ON m.organization_id = i.organization_id AND m.id = i.message_id
      WHERE i.type = 'reply' AND i.occurred_at >= ${startOf(r)} AND i.occurred_at < ${endOf(r)}${mf}
    ),
    z AS (
      SELECT x.at, x.clk, x.rep, coalesce(c.timezone, ds.timezone, 'Europe/London') AS tz
      FROM x
      JOIN contacts c ON c.organization_id = x.organization_id AND c.id = x.contact_id
      LEFT JOIN deliverability_settings ds ON ds.organization_id = x.organization_id
    ),
    zones AS (SELECT DISTINCT tz FROM z),
    ok AS (SELECT zones.tz FROM zones WHERE zones.tz IN (SELECT name FROM pg_timezone_names)),
    loc AS (SELECT z.at AT TIME ZONE coalesce(ok.tz, 'UTC') AS t, z.clk, z.rep FROM z LEFT JOIN ok ON ok.tz = z.tz)
    SELECT extract(isodow FROM t)::int AS dow, extract(hour FROM t)::int AS hour,
      sum(clk)::int AS clicks, sum(rep)::int AS replies
    FROM loc GROUP BY 1, 2`);
  return rows.map((c) => ({ dow: Number(c.dow), hour: Number(c.hour), clicks: Number(c.clicks), replies: Number(c.replies) }));
}

// ───────────────────────── mailboxes ─────────────────────────

export interface MailboxRow extends MetricCounts {
  id: string; orgId: string; address: string; status: string; pausedReason: string | null; dailyLimit: number;
  warmupStartDate: string | null; warmupStartVolume: number; warmupGrowthPct: number; warmupTarget: number | null;
}

/** Every mailbox in scope with its cohort counts (mailboxes without sends included, with zeros). */
export async function mailboxReport(tx: Tx, r: DateRange, f: ReportFilters, rs: number): Promise<MailboxRow[]> {
  const counts = await aggregate(tx, r, 'mailbox', f, rs, 1000);
  const boxes = await q<Omit<MailboxRow, keyof MetricCounts>>(tx, sql`
    SELECT id, organization_id AS "orgId", address, status, paused_reason AS "pausedReason", daily_limit AS "dailyLimit",
      warmup_start_date::text AS "warmupStartDate", warmup_start_volume AS "warmupStartVolume",
      warmup_growth_pct::float AS "warmupGrowthPct", warmup_target AS "warmupTarget"
    FROM mailboxes WHERE TRUE ${f.orgId ? sql`AND organization_id = ${f.orgId}` : sql``}
      ${f.mailboxId ? sql`AND id = ${f.mailboxId}` : sql``}
    ORDER BY address`);
  return boxes.map((b) => {
    const c = counts.find((x) => x.key === b.id);
    return { ...ZERO_COUNTS, ...(c ? strip(c) : {}), ...b, dailyLimit: Number(b.dailyLimit), warmupStartVolume: Number(b.warmupStartVolume), warmupGrowthPct: Number(b.warmupGrowthPct) };
  }).sort((a, b) => b.sent - a.sent || a.address.localeCompare(b.address));
}

// ───────────────────────── workflows ─────────────────────────

export interface WorkflowRow {
  id: string; orgId: string; key: string; name: string; active: boolean;
  enrolled: number; done: number; skipped: number; cancelled: number; waiting: number;
  followups: number; delivered: number; genuineClicks: number; replies: number; unsubscribes: number;
}

/**
 * Prebuilt workflow rules: people enrolled in the range (workflow_enrollments) and the follow-up
 * emails they sent, with genuine clicks and replies to those follow-ups.
 */
export async function workflowReport(tx: Tx, r: DateRange, f: ReportFilters, rs: number): Promise<WorkflowRow[]> {
  const org = f.orgId ? sql`AND w.organization_id = ${f.orgId}` : sql``;
  const rows = await q<WorkflowRow>(tx, sql`
    WITH ${cohort(r, { orgId: f.orgId }, rs, sql` AND m.kind = 'followup' AND m.workflow_id IS NOT NULL`)},
    fu AS (
      SELECT m.workflow_id, count(*)::int AS followups, count(m.accepted_at)::int AS delivered,
        count(*) FILTER (WHERE ev.gclick)::int AS gc, count(*) FILTER (WHERE ib.rep)::int AS rep,
        count(*) FILTER (WHERE ib.uns)::int AS uns
      FROM m LEFT JOIN ev ON ev.message_id = m.id LEFT JOIN ib ON ib.message_id = m.id
      GROUP BY 1
    ),
    en AS (
      SELECT en.workflow_id, count(*)::int AS enrolled,
        count(*) FILTER (WHERE en.status = 'done')::int AS done, count(*) FILTER (WHERE en.status = 'skipped')::int AS skipped,
        count(*) FILTER (WHERE en.status = 'cancelled')::int AS cancelled, count(*) FILTER (WHERE en.status = 'waiting')::int AS waiting
      FROM workflow_enrollments en
      WHERE en.created_at >= ${startOf(r)} AND en.created_at < ${endOf(r)} ${f.orgId ? sql`AND en.organization_id = ${f.orgId}` : sql``}
      GROUP BY 1
    )
    SELECT w.id, w.organization_id AS "orgId", w.key, w.name, w.is_active AS active,
      coalesce(en.enrolled, 0) AS enrolled, coalesce(en.done, 0) AS done, coalesce(en.skipped, 0) AS skipped,
      coalesce(en.cancelled, 0) AS cancelled, coalesce(en.waiting, 0) AS waiting,
      coalesce(fu.followups, 0) AS followups, coalesce(fu.delivered, 0) AS delivered,
      coalesce(fu.gc, 0) AS "genuineClicks", coalesce(fu.rep, 0) AS replies, coalesce(fu.uns, 0) AS unsubscribes
    FROM workflows w
    LEFT JOIN en ON en.workflow_id = w.id
    LEFT JOIN fu ON fu.workflow_id = w.id
    WHERE (en.enrolled IS NOT NULL OR fu.followups IS NOT NULL OR (w.is_active AND w.config ? 'delay_hours')) ${org}
    ORDER BY coalesce(fu.followups, 0) DESC, coalesce(en.enrolled, 0) DESC, w.name`);
  const n = (v: unknown) => Number(v ?? 0);
  return rows.map((w) => ({
    ...w, enrolled: n(w.enrolled), done: n(w.done), skipped: n(w.skipped), cancelled: n(w.cancelled), waiting: n(w.waiting),
    followups: n(w.followups), delivered: n(w.delivered), genuineClicks: n(w.genuineClicks), replies: n(w.replies), unsubscribes: n(w.unsubscribes),
  }));
}

// ───────────────────────── cross-business ─────────────────────────

export interface BusinessCompareRow extends AggRow { contacts: number; newLeads: number; spark: Record<string, { sent: number; genuine: number }> }

/**
 * One row per business in scope (including businesses that sent nothing), with spark data per
 * bucket from the daily rollups (rollup_org_ruleset_day_idx). Rollups count events on the day they
 * happened, so the sparkline shows activity, while the row totals use the cohort.
 */
export async function businessComparison(tx: Tx, r: DateRange, unit: TimeUnit, rs: number): Promise<BusinessCompareRow[]> {
  const counts = await aggregate(tx, r, 'business', {}, rs, 1000);
  const orgs = await q<{ id: string; name: string; color: string; contacts: number; leads: number }>(tx, sql`
    SELECT o.id, o.name, o.color,
      (SELECT count(*)::int FROM contacts c WHERE c.organization_id = o.id AND c.status <> 'erased') AS contacts,
      (SELECT count(*)::int FROM leads l WHERE l.organization_id = o.id AND l.status <> 'engaged'
         AND l.created_at >= ${startOf(r)} AND l.created_at < ${endOf(r)}) AS leads
    FROM organizations o ORDER BY o.name`);
  const spark = await q<{ org: string; key: string; sent: number; genuine: number }>(tx, sql`
    SELECT organization_id AS org, to_char(date_trunc(${unit}, day), 'YYYY-MM-DD') AS key,
      sum(attempted)::int AS sent, sum(human_clicks)::int AS genuine
    FROM rollup_campaign_daily
    WHERE ruleset_version = ${rs} AND day >= ${r.from}::date AND day <= ${r.to}::date
    GROUP BY 1, 2`);
  return orgs.map((o) => {
    const c = counts.find((x) => x.key === o.id);
    return {
      ...ZERO_COUNTS, ...(c ? strip(c) : {}), key: o.id, label: o.name, color: o.color,
      contacts: Number(o.contacts), newLeads: Number(o.leads),
      spark: Object.fromEntries(spark.filter((s) => s.org === o.id).map((s) => [s.key, { sent: Number(s.sent), genuine: Number(s.genuine) }])),
    };
  });
}

// ───────────────────────── filter options ─────────────────────────

export interface FilterOptions {
  campaigns: { id: string; orgId: string; name: string }[];
  mailboxes: { id: string; orgId: string; address: string }[];
  owners: { id: string; orgId: string; name: string }[];
  tags: string[];
}

/** Choices for the report filters and the custom report builder. */
export async function filterOptions(tx: Tx): Promise<FilterOptions> {
  const campaigns = await q<FilterOptions['campaigns'][number]>(tx, sql`
    SELECT id, organization_id AS "orgId", name FROM campaigns WHERE status <> 'draft' ORDER BY created_at DESC LIMIT 300`);
  const mailboxes = await q<FilterOptions['mailboxes'][number]>(tx, sql`
    SELECT id, organization_id AS "orgId", address FROM mailboxes ORDER BY address LIMIT 300`);
  const owners = await q<FilterOptions['owners'][number]>(tx, sql`
    SELECT id, organization_id AS "orgId", name FROM lead_owners ORDER BY name LIMIT 300`);
  // Distinct tags from a bounded sample of recent contacts (a full scan of 100k+ contacts is not needed for a menu).
  const tags = await q<{ tag: string }>(tx, sql`
    SELECT DISTINCT t.tag FROM (SELECT tags FROM contacts WHERE cardinality(tags) > 0 ORDER BY created_at DESC LIMIT 20000) c
    CROSS JOIN LATERAL unnest(c.tags) AS t(tag) ORDER BY 1 LIMIT 200`);
  return { campaigns, mailboxes, owners, tags: tags.map((t) => t.tag) };
}
