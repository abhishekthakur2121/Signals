import { rowsOf, withTenant } from '@signal/db';
import { sql } from 'drizzle-orm';
import { apiAuth, apiError, apiJson, decodeCursor, encodeCursor, pageLimit } from '@/lib/api-v1';
import { db } from '@/lib/db';
import { LEAD_STATUSES } from '@/lib/leads';

export const dynamic = 'force-dynamic';

/**
 * GET /api/v1/leads?status=new&limit=50&cursor=...
 * Newest first. Needs a key with read (or write) scope.
 */
export async function GET(req: Request) {
  const a = await apiAuth(req, 'read');
  if (a instanceof Response) return a;
  const u = new URL(req.url);
  const status = u.searchParams.get('status');
  if (status && !(LEAD_STATUSES as readonly string[]).includes(status)) {
    return apiError(400, 'invalid_status', `status must be one of ${LEAD_STATUSES.join(', ')}`, a.headers);
  }
  const cursor = decodeCursor(u.searchParams.get('cursor'));
  if (cursor === 'invalid') return apiError(400, 'invalid_cursor', 'Use the next_cursor value from the previous page.', a.headers);
  const limit = pageLimit(u.searchParams.get('limit'));
  const orgId = a.key.orgId;

  const rows = await withTenant(db(), a.ctx, async (tx) => rowsOf<{
    id: string; status: string; score: number; source: string; genuine_clicks: number; replies: number;
    created_at: string; last_activity_at: string; assigned_at: string | null;
    contact_id: string; email: string; first_name: string | null; last_name: string | null; company: string | null;
    owner_name: string | null; owner_email: string | null;
  }>(await tx.execute(sql`
    SELECT l.id, l.status, l.score, l.source, l.genuine_clicks, l.replies, l.created_at, l.last_activity_at, l.assigned_at,
           c.id AS contact_id, c.email, c.first_name, c.last_name, c.company, lo.name AS owner_name, lo.email AS owner_email
    FROM leads l
    JOIN contacts c ON c.organization_id = l.organization_id AND c.id = l.contact_id
    LEFT JOIN lead_owners lo ON lo.organization_id = l.organization_id AND lo.id = l.owner_id
    WHERE l.organization_id = ${orgId}
      AND (${status}::text IS NULL OR l.status = ${status})
      AND (${cursor?.at ?? null}::timestamptz IS NULL OR (l.created_at, l.id) < (${cursor?.at ?? null}::timestamptz, ${cursor?.id ?? null}::uuid))
    ORDER BY l.created_at DESC, l.id DESC
    LIMIT ${limit + 1}`)));

  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return apiJson({
    data: page.map((r) => ({
      id: r.id, status: r.status, score: r.score, source: r.source, genuine_clicks: r.genuine_clicks, replies: r.replies,
      created_at: new Date(r.created_at).toISOString(), last_activity_at: new Date(r.last_activity_at).toISOString(),
      assigned_at: r.assigned_at ? new Date(r.assigned_at).toISOString() : null,
      contact: { id: r.contact_id, email: r.email, first_name: r.first_name, last_name: r.last_name, company: r.company },
      owner: r.owner_email ? { name: r.owner_name, email: r.owner_email } : null,
    })),
    next_cursor: rows.length > limit && last ? encodeCursor(last.created_at, last.id) : null,
  }, 200, a.headers);
}
