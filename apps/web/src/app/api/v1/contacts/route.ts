import { normalizeEmail, rowsOf, withTenant } from '@signal/db';
import { sql } from 'drizzle-orm';
import { apiAuth, apiError, apiJson, decodeCursor, encodeCursor, pageLimit } from '@/lib/api-v1';
import { audit } from '@/lib/audit';
import { pecrWarning, upsertContact, validateContact } from '@/lib/contact-input';
import { CONTACT_STATUSES } from '@/lib/contacts';
import { db } from '@/lib/db';

export const dynamic = 'force-dynamic';

const MAX_BODY = 16 * 1024;

/** GET /api/v1/contacts?status=active&tag=prospects&limit=50&cursor=... (read scope). Newest first. */
export async function GET(req: Request) {
  const a = await apiAuth(req, 'read');
  if (a instanceof Response) return a;
  const u = new URL(req.url);
  const status = u.searchParams.get('status');
  if (status && !(CONTACT_STATUSES as readonly string[]).includes(status)) {
    return apiError(400, 'invalid_status', `status must be one of ${CONTACT_STATUSES.join(', ')}`, a.headers);
  }
  const tag = u.searchParams.get('tag')?.toLowerCase().slice(0, 40) || null;
  const cursor = decodeCursor(u.searchParams.get('cursor'));
  if (cursor === 'invalid') return apiError(400, 'invalid_cursor', 'Use the next_cursor value from the previous page.', a.headers);
  const limit = pageLimit(u.searchParams.get('limit'));

  const rows = await withTenant(db(), a.ctx, async (tx) => rowsOf<{
    id: string; email: string; first_name: string | null; last_name: string | null; company: string | null; status: string;
    recipient_type: string; lawful_basis: string | null; tags: string[]; source: string | null; created_at: string;
  }>(await tx.execute(sql`
    SELECT id, email, first_name, last_name, company, status, recipient_type, lawful_basis, tags, source, created_at
    FROM contacts
    WHERE organization_id = ${a.key.orgId}
      AND (${status}::text IS NULL OR status = ${status})
      AND (${tag}::text IS NULL OR ${tag} = ANY (tags))
      AND (${cursor?.at ?? null}::timestamptz IS NULL OR (created_at, id) < (${cursor?.at ?? null}::timestamptz, ${cursor?.id ?? null}::uuid))
    ORDER BY created_at DESC, id DESC
    LIMIT ${limit + 1}`)));

  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return apiJson({
    data: page.map((r) => ({
      id: r.id, email: r.status === 'erased' ? null : r.email, first_name: r.first_name, last_name: r.last_name, company: r.company,
      status: r.status, recipient_type: r.recipient_type, lawful_basis: r.lawful_basis, tags: r.tags ?? [], source: r.source,
      created_at: new Date(r.created_at).toISOString(),
    })),
    next_cursor: rows.length > limit && last ? encodeCursor(last.created_at, last.id) : null,
  }, 200, a.headers);
}

/**
 * POST /api/v1/contacts (write scope). Same rules as the Contacts screen: recipient_type and
 * lawful_basis are required; an existing contact only has missing details and tags filled in (its
 * status, basis and consent evidence never change); erased people are never re-added.
 */
export async function POST(req: Request) {
  const a = await apiAuth(req, 'write');
  if (a instanceof Response) return a;
  if (!(req.headers.get('content-type') ?? '').toLowerCase().startsWith('application/json')) {
    return apiError(415, 'unsupported_media_type', 'Send a JSON body with Content-Type: application/json.', a.headers);
  }
  const text = await req.text();
  if (text.length > MAX_BODY) return apiError(413, 'too_large', 'The body must be under 16 KB.', a.headers);
  let body: unknown;
  try { body = JSON.parse(text); } catch { return apiError(400, 'invalid_json', 'The body is not valid JSON.', a.headers); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return apiError(400, 'invalid_body', 'Send one contact as a JSON object.', a.headers);

  const v = validateContact(body as Record<string, unknown>, 'api');
  if (!v.ok) return apiError(422, 'invalid_contact', v.error, a.headers);
  const c = v.value;

  const res = await withTenant(db(), a.ctx, async (tx) => {
    const outcome = await upsertContact(tx, a.key.orgId, c);
    if (outcome === 'skipped') return { outcome, id: null };
    const [row] = rowsOf<{ id: string }>(await tx.execute(sql`
      SELECT id FROM contacts WHERE organization_id = ${a.key.orgId} AND email_normalized = ${normalizeEmail(c.email)}`));
    await audit(tx, {
      groupId: a.key.groupId, organizationId: a.key.orgId, actorUserId: null,
      action: outcome === 'added' ? 'contact.create' : 'contact.update', entityType: 'contact', entityId: row?.id,
      metadata: { via: 'api', apiKeyId: a.key.keyId, source: c.source, tags: c.tags },
    });
    return { outcome, id: row?.id ?? null };
  });

  if (res.outcome === 'skipped') {
    return apiError(409, 'erased', 'This address belongs to a person who asked to be erased, so it cannot be added again.', a.headers);
  }
  return apiJson({
    id: res.id, result: res.outcome,
    ...(pecrWarning(c) ? { warning: 'Individuals saved under legitimate interests: under PECR, marketing to individuals needs consent or a soft opt-in.' } : {}),
  }, res.outcome === 'added' ? 201 : 200, a.headers);
}
