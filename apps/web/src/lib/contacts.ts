import 'server-only';
import { rowsOf, withTenant, type TenantContext } from '@signal/db';
import { sql } from 'drizzle-orm';
import { db } from './db';

export const CONTACT_STATUSES = ['active', 'unsubscribed', 'bounced', 'complained', 'suppressed', 'erased'] as const;
export const BASIS_LABEL: Record<string, string> = {
  legitimate_interests: 'Legitimate interests', consent: 'Consent', contract: 'Contract', soft_opt_in: 'Soft opt-in',
};

export interface ContactRow {
  id: string; orgId: string; email: string; firstName: string | null; lastName: string | null; company: string | null;
  status: string; recipientType: string; lawfulBasis: string | null; tags: string[]; createdAt: string; leadId: string | null;
}

export async function listContacts(ctx: TenantContext, f: { status?: string; q?: string; tag?: string }, limit = 500) {
  const status = f.status && (CONTACT_STATUSES as readonly string[]).includes(f.status) ? f.status : null;
  const q = f.q ? `%${f.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%` : null;
  const tag = f.tag ? f.tag.toLowerCase().slice(0, 40) : null;
  return withTenant(db(), ctx, async (tx) => {
    const rows = rowsOf<{
      id: string; organization_id: string; email: string; first_name: string | null; last_name: string | null; company: string | null;
      status: string; recipient_type: string; lawful_basis: string | null; tags: string[]; created_at: string; lead_id: string | null;
    }>(await tx.execute(sql`
      SELECT c.id, c.organization_id, c.email, c.first_name, c.last_name, c.company, c.status, c.recipient_type, c.lawful_basis,
             c.tags, c.created_at, l.id AS lead_id
      FROM contacts c
      LEFT JOIN leads l ON l.organization_id = c.organization_id AND l.contact_id = c.id
      WHERE (${status}::text IS NULL OR c.status = ${status})
        AND (${tag}::text IS NULL OR ${tag} = ANY (c.tags))
        AND (${q}::text IS NULL OR c.email ILIKE ${q} OR c.company ILIKE ${q}
             OR (COALESCE(c.first_name, '') || ' ' || COALESCE(c.last_name, '')) ILIKE ${q})
      ORDER BY c.created_at DESC, c.id
      LIMIT ${limit}`));
    const [t] = rowsOf<{ n: number }>(await tx.execute(sql`
      SELECT count(*)::int AS n FROM contacts c
      WHERE (${status}::text IS NULL OR c.status = ${status})
        AND (${tag}::text IS NULL OR ${tag} = ANY (c.tags))
        AND (${q}::text IS NULL OR c.email ILIKE ${q} OR c.company ILIKE ${q}
             OR (COALESCE(c.first_name, '') || ' ' || COALESCE(c.last_name, '')) ILIKE ${q})`));
    const counts = rowsOf<{ status: string; n: number }>(await tx.execute(sql`SELECT status, count(*)::int AS n FROM contacts GROUP BY status`));
    const tags = rowsOf<{ tag: string; n: number }>(await tx.execute(sql`
      SELECT t AS tag, count(*)::int AS n FROM contacts, unnest(tags) AS t GROUP BY t ORDER BY n DESC, t LIMIT 20`));
    return {
      rows: rows.map((r): ContactRow => ({
        id: r.id, orgId: r.organization_id, email: r.email, firstName: r.first_name, lastName: r.last_name, company: r.company,
        status: r.status, recipientType: r.recipient_type, lawfulBasis: r.lawful_basis, tags: r.tags ?? [], createdAt: r.created_at, leadId: r.lead_id,
      })),
      total: t?.n ?? 0,
      counts: Object.fromEntries(counts.map((c) => [c.status, c.n])) as Record<string, number>,
      tags,
    };
  });
}

/** Tags: lower-case, [a-z0-9-] only, at most 10. */
export function parseTags(v: string): string[] {
  const out: string[] = [];
  for (const raw of v.split(/[,;]/)) {
    const t = raw.trim().toLowerCase().replace(/\s+/g, '-').replace(/[^a-z0-9-]/g, '').slice(0, 40);
    if (t && !out.includes(t)) out.push(t);
    if (out.length >= 10) break;
  }
  return out;
}

/** RFC 4180-style CSV parser: quoted fields, escaped quotes, commas/newlines inside quotes, CRLF. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  const s = text.replace(/^﻿/, '');
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (quoted) {
      if (ch === '"') {
        if (s[i + 1] === '"') { field += '"'; i++; } else quoted = false;
      } else field += ch;
      continue;
    }
    if (ch === '"') quoted = true;
    else if (ch === ',') { row.push(field); field = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && s[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.some((c) => c.trim() !== '')) rows.push(row);
      row = [];
    } else field += ch;
  }
  row.push(field);
  if (row.some((c) => c.trim() !== '')) rows.push(row);
  return rows;
}
