import 'server-only';
import { rowsOf, withTenant, type TenantContext } from '@signal/db';
import { sql } from 'drizzle-orm';
import { db } from './db';
import { COUNT_CAP, countCapped, decodeCursor, finishPage, keyset, likePattern, PAGE_SIZE, type Count, type Dir, type KeyKind } from './paging';

export const CONTACT_STATUSES = ['active', 'unsubscribed', 'bounced', 'complained', 'suppressed', 'erased'] as const;
export const BASIS_LABEL: Record<string, string> = {
  legitimate_interests: 'Legitimate interests', consent: 'Consent', contract: 'Contract', soft_opt_in: 'Soft opt-in',
};

export interface ContactRow {
  id: string; orgId: string; email: string; firstName: string | null; lastName: string | null; company: string | null;
  status: string; recipientType: string; lawfulBasis: string | null; tags: string[]; createdAt: string; leadId: string | null;
}

/**
 * Searchable text of a contact. Must match the expression of contacts_search_trgm_idx in
 * migrations/0008_performance.sql exactly, or the trigram index is not used.
 */
export const CONTACT_SEARCH = (alias: string) => sql.raw(
  `(${alias}.email || ' ' || COALESCE(${alias}.first_name, '') || ' ' || COALESCE(${alias}.last_name, '') || ' ' || COALESCE(${alias}.company, ''))`);

const KEY_KINDS: KeyKind[] = ['ts', 'uuid'];
/** Tags shown as filter chips are taken from the newest contacts, so the query stays bounded. */
const TAG_SAMPLE = 20_000;

export interface ContactFilter { status?: string; q?: string; tag?: string; cursor?: string; dir?: Dir }

/** One page (50) of contacts, newest first, plus capped counts for the tabs. Never reads the whole table. */
export async function listContacts(ctx: TenantContext, f: ContactFilter, limit = PAGE_SIZE) {
  const status = f.status && (CONTACT_STATUSES as readonly string[]).includes(f.status) ? f.status : null;
  const q = likePattern(f.q);
  const tag = f.tag ? f.tag.toLowerCase().slice(0, 40) : null;
  const cursor = decodeCursor(f.cursor, KEY_KINDS);
  const dir: Dir = f.dir === 'prev' ? 'prev' : 'next';
  const where = sql`(${status}::text IS NULL OR c.status = ${status})
        AND (${tag}::text IS NULL OR c.tags @> ARRAY[${tag}::text])
        AND (${q}::text IS NULL OR ${CONTACT_SEARCH('c')} ILIKE ${q})`;
  const ks = keyset([sql`c.created_at`, sql`c.id`], KEY_KINDS, cursor, dir);
  return withTenant(db(), ctx, async (tx) => {
    const fetched = rowsOf<{
      id: string; organization_id: string; email: string; first_name: string | null; last_name: string | null; company: string | null;
      status: string; recipient_type: string; lawful_basis: string | null; tags: string[]; created_at: string; k_ts: string; lead_id: string | null;
    }>(await tx.execute(sql`
      SELECT c.id, c.organization_id, c.email, c.first_name, c.last_name, c.company, c.status, c.recipient_type, c.lawful_basis,
             c.tags, c.created_at, c.created_at::text AS k_ts,
             (SELECT l.id FROM leads l WHERE l.organization_id = c.organization_id AND l.contact_id = c.id) AS lead_id
      FROM contacts c
      WHERE ${where} AND ${ks.where}
      ORDER BY ${ks.order}
      LIMIT ${limit + 1}`));
    const page = finishPage(fetched, limit, cursor, dir, (r) => [r.k_ts, r.id]);
    const total = await countCapped(tx, sql`FROM contacts c WHERE ${where}`);
    const statusCounts = rowsOf<{ status: string; n: number }>(await tx.execute(sql`
      SELECT s.status, (SELECT count(*)::int FROM (SELECT 1 FROM contacts c WHERE c.status = s.status LIMIT ${COUNT_CAP + 1}) x) AS n
      FROM unnest(${`{${CONTACT_STATUSES.join(',')}}`}::text[]) AS s(status)`));
    const all = await countCapped(tx, sql`FROM contacts c`);
    const tags = rowsOf<{ tag: string; n: number }>(await tx.execute(sql`
      SELECT t AS tag, count(*)::int AS n
      FROM (SELECT tags FROM contacts ORDER BY created_at DESC LIMIT ${TAG_SAMPLE}) c, unnest(c.tags) AS t
      GROUP BY t ORDER BY n DESC, t LIMIT 20`));
    return {
      rows: page.rows.map((r): ContactRow => ({
        id: r.id, orgId: r.organization_id, email: r.email, firstName: r.first_name, lastName: r.last_name, company: r.company,
        status: r.status, recipientType: r.recipient_type, lawfulBasis: r.lawful_basis, tags: r.tags ?? [], createdAt: r.created_at, leadId: r.lead_id,
      })),
      next: page.next,
      prev: page.prev,
      total,
      all,
      counts: Object.fromEntries(statusCounts.map((c) => [c.status, { n: Math.min(c.n, COUNT_CAP + 1), exact: c.n <= COUNT_CAP }])) as Record<string, Count>,
      tags,
      tagsSampled: !all.exact || all.n > TAG_SAMPLE,
    };
  });
}

/** Tags: lower-case, [a-z0-9-] only, at most 10 (shared with the streaming CSV import). */
export { parseTags } from '@signal/db';
