import 'server-only';
import { CONTACT_EMAIL as DB_CONTACT_EMAIL, isValidTimezone, LAWFUL_BASES as DB_LAWFUL_BASES, normalizeEmail, RECIPIENT_TYPES as DB_RECIPIENT_TYPES, rowsOf, type Tx } from '@signal/db';
import { sql } from 'drizzle-orm';
import { parseTags } from './contacts';

/**
 * Contact validation and saving rules shared by the Contacts screen and the REST API
 * (POST /api/v1/contacts), so both apply exactly the same checks and consent rules.
 */
// One source of truth with the streaming CSV import (packages/db/src/contact-import.ts).
export const CONTACT_EMAIL = DB_CONTACT_EMAIL;
export const RECIPIENT_TYPES: readonly string[] = DB_RECIPIENT_TYPES;
export const LAWFUL_BASES: readonly string[] = DB_LAWFUL_BASES;

export interface ContactInput {
  email: string; firstName: string | null; lastName: string | null; company: string | null;
  recipientType: string; lawfulBasis: string | null; source: string | null; tags: string[];
  /** IANA time zone for recipient-local send windows; invalid values are dropped. */
  timezone?: string | null;
}

const clean = (v: unknown, max: number): string | null => {
  const s = typeof v === 'string' ? v.trim().slice(0, max) : '';
  return s || null;
};

/** Validates one contact. Recipient type and lawful basis are required (UK GDPR / PECR). */
export function validateContact(raw: Record<string, unknown>, defaultSource: string): { ok: true; value: ContactInput } | { ok: false; error: string } {
  const email = typeof raw.email === 'string' ? raw.email.trim().slice(0, 320) : '';
  const type = typeof raw.recipient_type === 'string' ? raw.recipient_type : '';
  const basis = typeof raw.lawful_basis === 'string' ? raw.lawful_basis : '';
  if (!CONTACT_EMAIL.test(email)) return { ok: false, error: 'email is missing or not a valid address' };
  if (!RECIPIENT_TYPES.includes(type)) return { ok: false, error: `recipient_type must be one of ${RECIPIENT_TYPES.join(', ')}` };
  if (!LAWFUL_BASES.includes(basis)) return { ok: false, error: `lawful_basis must be one of ${LAWFUL_BASES.join(', ')}` };
  const tags = Array.isArray(raw.tags) ? raw.tags.filter((t): t is string => typeof t === 'string').join(',') : typeof raw.tags === 'string' ? raw.tags : '';
  return {
    ok: true,
    value: {
      email, firstName: clean(raw.first_name, 100), lastName: clean(raw.last_name, 100), company: clean(raw.company, 200),
      recipientType: type, lawfulBasis: basis, source: clean(raw.source, 100) ?? defaultSource, tags: parseTags(tags.slice(0, 400)),
      timezone: typeof raw.timezone === 'string' && isValidTimezone(raw.timezone.trim()) ? raw.timezone.trim() : null,
    },
  };
}

/** Individuals and sole traders need consent or a soft opt-in for marketing (PECR). */
export const pecrWarning = (c: Pick<ContactInput, 'recipientType' | 'lawfulBasis'>) =>
  c.recipientType === 'individual' && c.lawfulBasis === 'legitimate_interests';

/**
 * Insert, or fill in an existing contact. Never changes an existing contact's status (an unsubscribe,
 * bounce or erasure must stick) and never overwrites recorded GDPR basis/consent evidence.
 * Erased contacts are left alone (skipped).
 */
// Tags are already restricted to [a-z0-9-], so a Postgres array literal needs no quoting.
// (Drizzle would spread a JS array into separate parameters.)
export async function upsertContact(tx: Tx, orgId: string, c: ContactInput): Promise<'added' | 'updated' | 'skipped'> {
  const [r] = rowsOf<{ inserted: boolean }>(await tx.execute(sql`
    INSERT INTO contacts (organization_id, email, email_normalized, first_name, last_name, company, recipient_type,
                          lawful_basis, source, collected_at, tags, timezone)
    VALUES (${orgId}, ${c.email}, ${normalizeEmail(c.email)}, ${c.firstName}, ${c.lastName}, ${c.company}, ${c.recipientType},
            ${c.lawfulBasis}, ${c.source}, now(), ${`{${c.tags.join(',')}}`}::text[], ${c.timezone ?? null})
    ON CONFLICT (organization_id, email_normalized) DO UPDATE SET
      first_name = COALESCE(EXCLUDED.first_name, contacts.first_name),
      last_name  = COALESCE(EXCLUDED.last_name, contacts.last_name),
      company    = COALESCE(EXCLUDED.company, contacts.company),
      timezone   = COALESCE(EXCLUDED.timezone, contacts.timezone),
      tags       = (SELECT COALESCE(array_agg(DISTINCT t), '{}') FROM unnest(contacts.tags || EXCLUDED.tags) AS t)
    WHERE contacts.status <> 'erased'
    RETURNING (xmax = 0) AS inserted`));
  return !r ? 'skipped' : r.inserted ? 'added' : 'updated';
}
