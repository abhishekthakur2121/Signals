import { sql, type SQL } from 'drizzle-orm';
import { rowsOf, type Tx } from '../tenant';
import type { Audience, AudienceCondition } from './graph';

/**
 * Compiles an enrollment audience into a SQL predicate over `contacts c` (alias fixed to c).
 * Every value is a bound parameter; field names are validated by parseAudience() and still
 * passed as parameters (c.custom_fields->>$1), never interpolated.
 */

const textArray = (values: readonly string[]): SQL =>
  values.length ? sql`ARRAY[${sql.join(values.map((v) => sql`${v}`), sql`, `)}]::text[]` : sql`ARRAY[]::text[]`;
const likeEsc = (v: string) => `%${v.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;

function condition(c: AudienceCondition): SQL {
  switch (c.kind) {
    case 'tags': {
      const arr = textArray(c.values);
      if (c.op === 'all') return sql`c.tags @> ${arr}`;
      if (c.op === 'none') return sql`NOT (c.tags && ${arr})`;
      return sql`c.tags && ${arr}`;
    }
    case 'company':
      if (c.op === 'is_set') return sql`COALESCE(btrim(c.company), '') <> ''`;
      if (c.op === 'not_set') return sql`COALESCE(btrim(c.company), '') = ''`;
      if (c.op === 'equals') return sql`lower(btrim(c.company)) = lower(${c.value})`;
      return sql`c.company ILIKE ${likeEsc(c.value)}`;
    case 'lead_status': {
      const statuses = c.values.filter((v) => v !== 'none');
      const none = c.values.includes('none');
      const inSet = sql`(EXISTS (SELECT 1 FROM leads l WHERE l.organization_id = c.organization_id AND l.contact_id = c.id
                          AND l.status = ANY (${textArray(statuses)}))
                  OR (${none}::boolean AND NOT EXISTS (SELECT 1 FROM leads l WHERE l.organization_id = c.organization_id AND l.contact_id = c.id)))`;
      return c.op === 'not_in' ? sql`NOT ${inSet}` : inSet;
    }
    case 'owner':
      if (c.op === 'none') return sql`NOT EXISTS (SELECT 1 FROM leads l WHERE l.organization_id = c.organization_id AND l.contact_id = c.id AND l.owner_id IS NOT NULL)`;
      if (c.op === 'any') return sql`EXISTS (SELECT 1 FROM leads l WHERE l.organization_id = c.organization_id AND l.contact_id = c.id AND l.owner_id IS NOT NULL)`;
      return sql`EXISTS (SELECT 1 FROM leads l WHERE l.organization_id = c.organization_id AND l.contact_id = c.id AND l.owner_id = ${c.ownerId}::uuid)`;
    case 'timezone':
      return c.op === 'not_set' ? sql`c.timezone IS NULL` : sql`c.timezone = ANY (${textArray(c.values)})`;
    case 'field': {
      const v = sql`(c.custom_fields->>${c.field})`;
      if (c.op === 'is_set') return sql`COALESCE(btrim(${v}), '') <> ''`;
      if (c.op === 'not_set') return sql`COALESCE(btrim(${v}), '') = ''`;
      if (c.op === 'equals') return sql`lower(btrim(${v})) = lower(${c.value})`;
      return sql`${v} ILIKE ${likeEsc(c.value)}`;
    }
    case 'created': {
      if (c.op === 'within_days') return sql`c.created_at >= now() - make_interval(days => ${Number(c.value) || 30})`;
      if (c.op === 'older_than_days') return sql`c.created_at < now() - make_interval(days => ${Number(c.value) || 30})`;
      if (!c.value) return sql`false`;
      return c.op === 'after' ? sql`c.created_at >= ${c.value}::date` : sql`c.created_at < ${c.value}::date`;
    }
  }
}

/** Predicate for "active contact in this audience". Use with FROM contacts c. */
export function audienceWhere(a: Audience): SQL {
  const parts = [sql`c.status = 'active'`, ...a.conditions.map(condition)];
  return sql.join(parts.map((p) => sql`(${p})`), sql` AND `);
}

/** How many active contacts of the business match the audience right now. */
export async function countAudience(tx: Tx, orgId: string, a: Audience): Promise<number> {
  const [r] = rowsOf<{ n: number }>(await tx.execute(sql`
    SELECT count(*)::int AS n FROM contacts c WHERE c.organization_id = ${orgId} AND ${audienceWhere(a)}`));
  return r?.n ?? 0;
}

/** A few matching people, for the builder's preview. */
export async function sampleAudience(tx: Tx, orgId: string, a: Audience, limit = 5): Promise<{ id: string; email: string; name: string | null; company: string | null }[]> {
  return rowsOf<{ id: string; email: string; name: string | null; company: string | null }>(await tx.execute(sql`
    SELECT c.id, c.email, NULLIF(concat_ws(' ', c.first_name, c.last_name), '') AS name, c.company
    FROM contacts c WHERE c.organization_id = ${orgId} AND ${audienceWhere(a)}
    ORDER BY c.created_at DESC LIMIT ${limit}`));
}

export async function contactMatches(tx: Tx, orgId: string, a: Audience, contactId: string): Promise<boolean> {
  const [r] = rowsOf<{ ok: boolean }>(await tx.execute(sql`
    SELECT EXISTS (SELECT 1 FROM contacts c WHERE c.organization_id = ${orgId} AND c.id = ${contactId} AND ${audienceWhere(a)}) AS ok`));
  return !!r?.ok;
}
