import 'server-only';
import { rowsOf, withTenant, type TenantContext } from '@signal/db';
import { sql } from 'drizzle-orm';
import { CONTACT_SEARCH } from './contacts';
import { db } from './db';
import { COUNT_CAP, countCapped, decodeCursor, finishPage, keyset, likePattern, PAGE_SIZE, type Count, type Dir, type KeyKind } from './paging';

export const LEAD_STATUSES = ['new', 'contacted', 'qualified', 'won', 'lost', 'engaged'] as const;
export type LeadStatus = (typeof LEAD_STATUSES)[number];
export const STATUS_LABEL: Record<LeadStatus, string> = {
  new: 'New', contacted: 'Contacted', qualified: 'Qualified', won: 'Won', lost: 'Lost', engaged: 'Warming up',
};

export interface LeadRow {
  id: string; orgId: string; status: LeadStatus; source: string; score: number; genuineClicks: number; botClicks: number; replies: number;
  email: string; firstName: string | null; lastName: string | null; company: string | null;
  ownerId: string | null; ownerName: string | null; lastActivityAt: string; assignedAt: string | null; hot: boolean;
}

export interface LeadFilter { status?: string; owner?: string; source?: string; q?: string; mineEmail?: string; cursor?: string; dir?: Dir }

/**
 * One page (50) of leads: highest score first, then most recent activity. For one status tab the
 * sort key is (score, last_activity_at, id), served by leads_org_status_rank_idx; the "All" tab puts
 * New leads first, so its key starts with (status = 'new').
 */
export async function listLeads(ctx: TenantContext, f: LeadFilter, limit = PAGE_SIZE) {
  const status = f.status && f.status !== 'all' && (LEAD_STATUSES as readonly string[]).includes(f.status) ? f.status : null;
  const source = f.source && ['outbound', 'inbound', 'manual'].includes(f.source) ? f.source : null;
  const q = likePattern(f.q);
  const owner = f.owner === 'unassigned' ? 'unassigned' : f.owner === 'mine' ? 'mine' : null;
  const kinds: KeyKind[] = status ? ['int', 'ts', 'uuid'] : ['bool', 'int', 'ts', 'uuid'];
  const cols = status ? [sql`l.score`, sql`l.last_activity_at`, sql`l.id`] : [sql`(l.status = 'new')`, sql`l.score`, sql`l.last_activity_at`, sql`l.id`];
  const cursor = decodeCursor(f.cursor, kinds);
  const dir: Dir = f.dir === 'prev' ? 'prev' : 'next';
  const ks = keyset(cols, kinds, cursor, dir);
  const where = sql`(${status}::text IS NULL OR l.status = ${status})
        AND (${source}::text IS NULL OR l.source = ${source})
        AND (${owner}::text IS NULL OR (${owner} = 'unassigned' AND l.owner_id IS NULL)
             OR (${owner} = 'mine' AND l.owner_id IN (SELECT lo2.id FROM lead_owners lo2 WHERE lo2.organization_id = l.organization_id
                                                     AND lower(lo2.email) = lower(${f.mineEmail ?? ''}))))
        AND (${q}::text IS NULL OR EXISTS (SELECT 1 FROM contacts c2 WHERE c2.organization_id = l.organization_id AND c2.id = l.contact_id
                                           AND ${CONTACT_SEARCH('c2')} ILIKE ${q}))`;
  return withTenant(db(), ctx, async (tx) => {
    const fetched = rowsOf<{
      id: string; organization_id: string; status: LeadStatus; source: string; score: number; genuine_clicks: number; bot_clicks: number; replies: number;
      email: string; first_name: string | null; last_name: string | null; company: string | null; owner_id: string | null; owner_name: string | null;
      last_activity_at: string; k_ts: string; assigned_at: string | null; hot: boolean;
    }>(await tx.execute(sql`
      SELECT l.id, l.organization_id, l.status, l.source, l.score, l.genuine_clicks, l.bot_clicks, l.replies,
             c.email, c.first_name, c.last_name, c.company, l.owner_id, lo.name AS owner_name, l.last_activity_at,
             l.last_activity_at::text AS k_ts, l.assigned_at, l.score >= o.hot_threshold AS hot
      FROM leads l
      JOIN contacts c ON c.organization_id = l.organization_id AND c.id = l.contact_id
      JOIN organizations o ON o.id = l.organization_id
      LEFT JOIN lead_owners lo ON lo.organization_id = l.organization_id AND lo.id = l.owner_id
      WHERE ${where} AND ${ks.where}
      ORDER BY ${ks.order}
      LIMIT ${limit + 1}`));
    const page = finishPage(fetched, limit, cursor, dir, (r) =>
      status ? [r.score, r.k_ts, r.id] : [r.status === 'new', r.score, r.k_ts, r.id]);
    const total = await countCapped(tx, sql`FROM leads l WHERE ${where}`);
    const counts = rowsOf<{ status: string; n: number }>(await tx.execute(sql`
      SELECT s.status, (SELECT count(*)::int FROM (SELECT 1 FROM leads l WHERE l.status = s.status LIMIT ${COUNT_CAP + 1}) x) AS n
      FROM unnest(${`{${LEAD_STATUSES.join(',')}}`}::text[]) AS s(status)`));
    return {
      rows: page.rows.map((r): LeadRow => ({
        id: r.id, orgId: r.organization_id, status: r.status, source: r.source, score: r.score, genuineClicks: r.genuine_clicks,
        botClicks: r.bot_clicks, replies: r.replies, email: r.email, firstName: r.first_name, lastName: r.last_name, company: r.company,
        ownerId: r.owner_id, ownerName: r.owner_name, lastActivityAt: r.last_activity_at, assignedAt: r.assigned_at, hot: r.hot,
      })),
      next: page.next,
      prev: page.prev,
      total,
      counts: Object.fromEntries(counts.map((c) => [c.status, { n: c.n, exact: c.n <= COUNT_CAP }])) as Record<string, Count>,
    };
  });
}

export interface Owner { id: string; name: string; email: string; active: boolean; leads: number; open: number; lastAssignedAt: string | null }

export async function listOwners(ctx: TenantContext, orgId: string): Promise<Owner[]> {
  return withTenant(db(), ctx, async (tx) => rowsOf<{ id: string; name: string; email: string; active: boolean; leads: number; open: number; last_assigned_at: string | null }>(await tx.execute(sql`
    SELECT lo.id, lo.name, lo.email, lo.active, lo.last_assigned_at,
      (SELECT count(*)::int FROM leads l WHERE l.organization_id = lo.organization_id AND l.owner_id = lo.id) AS leads,
      (SELECT count(*)::int FROM leads l WHERE l.organization_id = lo.organization_id AND l.owner_id = lo.id AND l.status IN ('new', 'contacted', 'qualified')) AS open
    FROM lead_owners lo WHERE lo.organization_id = ${orgId} ORDER BY lo.active DESC, lo.created_at`)).map((r) => ({
    id: r.id, name: r.name, email: r.email, active: r.active, leads: r.leads, open: r.open, lastAssignedAt: r.last_assigned_at,
  })));
}

export interface Activity { id: string; kind: string; points: number; detail: Record<string, unknown>; at: string; actor: string | null }

export async function getLead(ctx: TenantContext, leadId: string) {
  return withTenant(db(), ctx, async (tx) => {
    const [l] = rowsOf<{
      id: string; organization_id: string; status: LeadStatus; source: string; score: number; genuine_clicks: number; bot_clicks: number; replies: number;
      contact_id: string; email: string; first_name: string | null; last_name: string | null; company: string | null; contact_status: string;
      recipient_type: string; lawful_basis: string | null; source_detail: string | null; tags: string[]; custom_fields: Record<string, string>;
      owner_id: string | null; owner_name: string | null; owner_email: string | null; assigned_at: string | null; created_at: string;
      last_activity_at: string; hot_threshold: number; lead_threshold: number; first_campaign: string | null;
    }>(await tx.execute(sql`
      SELECT l.id, l.organization_id, l.status, l.source, l.score, l.genuine_clicks, l.bot_clicks, l.replies, l.contact_id,
             c.email, c.first_name, c.last_name, c.company, c.status AS contact_status, c.recipient_type, c.lawful_basis, c.source AS source_detail,
             c.tags, c.custom_fields, l.owner_id, lo.name AS owner_name, lo.email AS owner_email, l.assigned_at, l.created_at, l.last_activity_at,
             o.hot_threshold, o.lead_threshold, cp.name AS first_campaign
      FROM leads l
      JOIN contacts c ON c.organization_id = l.organization_id AND c.id = l.contact_id
      JOIN organizations o ON o.id = l.organization_id
      LEFT JOIN lead_owners lo ON lo.organization_id = l.organization_id AND lo.id = l.owner_id
      LEFT JOIN campaigns cp ON cp.organization_id = l.organization_id AND cp.id = l.first_campaign_id
      WHERE l.id = ${leadId}`));
    if (!l) return null;
    const activities = rowsOf<{ id: string; kind: string; points: number; detail: Record<string, unknown>; at: string; actor: string | null }>(await tx.execute(sql`
      SELECT a.id::text, a.kind, a.points, a.detail, a.at, u.name AS actor
      FROM lead_activities a LEFT JOIN users u ON u.id = a.actor_user_id
      WHERE a.organization_id = ${l.organization_id} AND a.lead_id = ${l.id}
      ORDER BY a.at DESC, a.id DESC LIMIT 300`));
    const emails = rowsOf<{ id: string; kind: string; status: string; subject: string | null; accepted_at: string | null; created_at: string; blocked_reason: string | null; campaign: string | null }>(await tx.execute(sql`
      SELECT m.id, m.kind, m.status, m.subject, m.accepted_at, m.created_at, m.blocked_reason, cp.name AS campaign
      FROM messages m LEFT JOIN campaigns cp ON cp.organization_id = m.organization_id AND cp.id = m.campaign_id
      WHERE m.organization_id = ${l.organization_id} AND m.contact_id = ${l.contact_id}
      ORDER BY m.created_at DESC LIMIT 50`));
    const waiting = rowsOf<{ name: string; due_at: string }>(await tx.execute(sql`
      SELECT w.name, e.due_at FROM workflow_enrollments e JOIN workflows w ON w.organization_id = e.organization_id AND w.id = e.workflow_id
      WHERE e.organization_id = ${l.organization_id} AND e.contact_id = ${l.contact_id} AND e.status = 'waiting' ORDER BY e.due_at`));
    return { lead: l, activities: activities as Activity[], emails, waiting };
  });
}

export async function leadSettings(ctx: TenantContext, orgId: string) {
  return withTenant(db(), ctx, async (tx) => {
    const [o] = rowsOf<{ lead_threshold: number; hot_threshold: number }>(await tx.execute(sql`
      SELECT lead_threshold, hot_threshold FROM organizations WHERE id = ${orgId}`));
    const forms = rowsOf<{ id: string; name: string; public_key: string; recipient_type: string; success_url: string | null; send_ack: boolean; active: boolean; submissions: number }>(await tx.execute(sql`
      SELECT f.id, f.name, f.public_key, f.recipient_type, f.success_url, f.send_ack, f.active,
        (SELECT count(*)::int FROM lead_activities a WHERE a.organization_id = f.organization_id AND a.kind = 'inbound_form' AND a.detail->>'formId' = f.id::text) AS submissions
      FROM inbound_forms f WHERE f.organization_id = ${orgId} ORDER BY f.created_at`));
    return { thresholds: o ?? { lead_threshold: 30, hot_threshold: 60 }, forms };
  });
}
