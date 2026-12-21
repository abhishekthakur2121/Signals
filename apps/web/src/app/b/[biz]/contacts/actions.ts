'use server';

import { isValidTimezone, normalizeEmail, withTenant } from '@signal/db';
import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { audit } from '@/lib/audit';
import { invalidateBusiness } from '@/lib/cache';
import { CONTACT_EMAIL, LAWFUL_BASES, RECIPIENT_TYPES, upsertContact, type ContactInput } from '@/lib/contact-input';
import { parseTags } from '@/lib/contacts';
import { db } from '@/lib/db';
import { opt, orgAction, str } from '@/lib/org';

const EMAIL = CONTACT_EMAIL;
const TYPES: readonly string[] = RECIPIENT_TYPES;
const BASES: readonly string[] = LAWFUL_BASES;
const upsert = upsertContact;

/** "America/New_York" style zone, or null when empty or unknown. */
const tz = (v: string | null | undefined) => { const s = (v ?? '').trim(); return isValidTimezone(s) ? s : null; };

export async function addContactAction(form: FormData) {
  const a = await orgAction(form, 'edit', 'contacts');
  const email = str(form, 'email', 320);
  const type = str(form, 'recipient_type');
  const basis = str(form, 'lawful_basis');
  if (!EMAIL.test(email) || !TYPES.includes(type) || !BASES.includes(basis)) redirect(`/b/${a.biz}/contacts?error=contact`);
  const c: ContactInput = {
    email, firstName: opt(form, 'first_name', 100), lastName: opt(form, 'last_name', 100), company: opt(form, 'company', 200),
    recipientType: type, lawfulBasis: basis, source: opt(form, 'source', 100) ?? 'manual', tags: parseTags(str(form, 'tags', 400)),
    timezone: tz(opt(form, 'timezone', 64)),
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
  invalidateBusiness(a.org.id);
  const warn = type === 'individual' && basis === 'legitimate_interests' ? '&warn=pecr' : '';
  if (outcome === 'skipped') redirect(`/b/${a.biz}/contacts?error=erased`);
  redirect(`/b/${a.biz}/contacts?done=${outcome}${warn}`);
}

// CSV import streams through app/api/contacts/import/route.ts (any size, batched, with progress).
