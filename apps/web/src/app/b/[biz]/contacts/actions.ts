'use server';

import { normalizeEmail, rowsOf, withTenant, type Tx } from '@signal/db';
import { sql } from 'drizzle-orm';
import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { audit } from '@/lib/audit';
import { parseCsv, parseTags } from '@/lib/contacts';
import { db } from '@/lib/db';
import { opt, orgAction, str } from '@/lib/org';

const EMAIL = /^[^@\s<>"',;]{1,64}@[^@\s<>"',;]+\.[^@\s<>"',;]{2,}$/;
const TYPES = ['corporate', 'individual', 'unknown'];
const BASES = ['legitimate_interests', 'consent', 'contract', 'soft_opt_in'];
const MAX_BYTES = 2 * 1024 * 1024;
const MAX_ROWS = 5000;

interface ContactInput {
  email: string; firstName: string | null; lastName: string | null; company: string | null;
  recipientType: string; lawfulBasis: string | null; source: string | null; tags: string[];
}

const clean = (v: string | undefined, max: number) => {
  const s = (v ?? '').trim().slice(0, max);
  return s || null;
};

/**
 * Insert, or fill in an existing contact. Never changes an existing contact's status (an unsubscribe,
 * bounce or erasure must stick) and never overwrites recorded GDPR basis/consent evidence.
 * Erased contacts are left alone (skipped).
 */
// Tags are already restricted to [a-z0-9-], so a Postgres array literal needs no quoting.
// (Drizzle would spread a JS array into separate parameters.)
async function upsert(tx: Tx, orgId: string, c: ContactInput): Promise<'added' | 'updated' | 'skipped'> {
  const [r] = rowsOf<{ inserted: boolean }>(await tx.execute(sql`
    INSERT INTO contacts (organization_id, email, email_normalized, first_name, last_name, company, recipient_type,
                          lawful_basis, source, collected_at, tags)
    VALUES (${orgId}, ${c.email}, ${normalizeEmail(c.email)}, ${c.firstName}, ${c.lastName}, ${c.company}, ${c.recipientType},
            ${c.lawfulBasis}, ${c.source}, now(), ${`{${c.tags.join(',')}}`}::text[])
    ON CONFLICT (organization_id, email_normalized) DO UPDATE SET
      first_name = COALESCE(EXCLUDED.first_name, contacts.first_name),
      last_name  = COALESCE(EXCLUDED.last_name, contacts.last_name),
      company    = COALESCE(EXCLUDED.company, contacts.company),
      tags       = (SELECT COALESCE(array_agg(DISTINCT t), '{}') FROM unnest(contacts.tags || EXCLUDED.tags) AS t)
    WHERE contacts.status <> 'erased'
    RETURNING (xmax = 0) AS inserted`));
  return !r ? 'skipped' : r.inserted ? 'added' : 'updated';
}

export async function addContactAction(form: FormData) {
  const a = await orgAction(form, 'edit', 'contacts');
  const email = str(form, 'email', 320);
  const type = str(form, 'recipient_type');
  const basis = str(form, 'lawful_basis');
  if (!EMAIL.test(email) || !TYPES.includes(type) || !BASES.includes(basis)) redirect(`/b/${a.biz}/contacts?error=contact`);
  const c: ContactInput = {
    email, firstName: opt(form, 'first_name', 100), lastName: opt(form, 'last_name', 100), company: opt(form, 'company', 200),
    recipientType: type, lawfulBasis: basis, source: opt(form, 'source', 100) ?? 'manual', tags: parseTags(str(form, 'tags', 400)),
  };
  const outcome = await withTenant(db(), a.ctx, async (tx) => {
    const o = await upsert(tx, a.org.id, c);
    if (o !== 'skipped') {
      await audit(tx, {
        groupId: a.actor.groupId, organizationId: a.org.id, actorUserId: a.actor.userId,
        action: o === 'added' ? 'contact.create' : 'contact.update', entityType: 'contact', metadata: { source: c.source, tags: c.tags }, ip: a.ip,
      });
    }
    return o;
  });
  revalidatePath(`/b/${a.biz}/contacts`);
  const warn = type === 'individual' && basis === 'legitimate_interests' ? '&warn=pecr' : '';
  if (outcome === 'skipped') redirect(`/b/${a.biz}/contacts?error=erased`);
  redirect(`/b/${a.biz}/contacts?done=${outcome}${warn}`);
}

const ALIASES: Record<string, keyof ContactInput> = {
  email: 'email', 'email address': 'email', 'e-mail': 'email', 'e-mail address': 'email', mail: 'email', 'work email': 'email',
  'first name': 'firstName', firstname: 'firstName', forename: 'firstName', 'given name': 'firstName',
  'last name': 'lastName', lastname: 'lastName', surname: 'lastName', 'family name': 'lastName',
  company: 'company', organisation: 'company', organization: 'company', 'company name': 'company', account: 'company',
  tags: 'tags', tag: 'tags',
};

export async function importContactsAction(form: FormData) {
  const a = await orgAction(form, 'edit', 'contacts');
  const file = form.get('file');
  const type = str(form, 'recipient_type');
  const basis = str(form, 'lawful_basis');
  const source = opt(form, 'source', 100) ?? 'csv import';
  const batchTags = parseTags(str(form, 'tag', 200));
  if (!(file instanceof File) || file.size === 0) redirect(`/b/${a.biz}/contacts?error=nofile`);
  if (file.size > MAX_BYTES) redirect(`/b/${a.biz}/contacts?error=toobig`);
  if (!TYPES.includes(type) || !BASES.includes(basis)) redirect(`/b/${a.biz}/contacts?error=basis`);

  const rows = parseCsv(await file.text());
  const header = (rows.shift() ?? []).map((h) => h.trim().toLowerCase().replace(/[_\s]+/g, ' '));
  const cols = header.map((h) => ALIASES[h] ?? null);
  if (!cols.includes('email')) redirect(`/b/${a.biz}/contacts?error=header`);
  if (rows.length > MAX_ROWS) redirect(`/b/${a.biz}/contacts?error=toomany`);

  const seen = new Set<string>();
  const items: ContactInput[] = [];
  let skipped = 0;
  for (const row of rows) {
    const get = (k: keyof ContactInput) => { const i = cols.indexOf(k); return i >= 0 ? row[i] : undefined; };
    const email = (get('email') ?? '').trim().slice(0, 320);
    const key = normalizeEmail(email);
    if (!EMAIL.test(email) || seen.has(key)) { skipped++; continue; }
    seen.add(key);
    const tags = parseTags([...batchTags, get('tags') ?? ''].join(','));
    items.push({
      email, firstName: clean(get('firstName'), 100), lastName: clean(get('lastName'), 100), company: clean(get('company'), 200),
      recipientType: type, lawfulBasis: basis, source, tags,
    });
  }

  const result = await withTenant(db(), a.ctx, async (tx) => {
    let added = 0, updated = 0;
    for (const c of items) {
      const o = await upsert(tx, a.org.id, c);
      if (o === 'added') added++; else if (o === 'updated') updated++; else skipped++;
    }
    await audit(tx, {
      groupId: a.actor.groupId, organizationId: a.org.id, actorUserId: a.actor.userId, action: 'contact.import', entityType: 'contact',
      metadata: { file: file.name.slice(0, 120), added, updated, skipped, recipientType: type, lawfulBasis: basis, source, tags: batchTags }, ip: a.ip,
    });
    return { added, updated };
  });
  revalidatePath(`/b/${a.biz}/contacts`);
  const warn = type === 'individual' && basis === 'legitimate_interests' ? '&warn=pecr' : '';
  redirect(`/b/${a.biz}/contacts?done=import&added=${result.added}&updated=${result.updated}&skipped=${skipped}${warn}`);
}
