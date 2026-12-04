'use server';

import { normalizeEmail, rowsOf, withTenant } from '@signal/db';
import { sql } from 'drizzle-orm';
import { redirect } from 'next/navigation';
import { audit } from '@/lib/audit';
import { requireActor, tenantContext } from '@/lib/auth/actor';
import { can, resolveScope } from '@/lib/auth/permissions';
import { clientIp } from '@/lib/auth/request';
import { db } from '@/lib/db';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Resolves the business from the URL slug (never from a hidden field) and checks 'manage'. */
async function authorise(form: FormData) {
  const actor = await requireActor();
  const biz = String(form.get('biz') ?? '');
  const contactId = String(form.get('contact') ?? '');
  const scope = resolveScope(actor, biz);
  if (scope.kind !== 'org' || !UUID.test(contactId) || !can(actor, scope.org.id, 'manage')) {
    redirect(`/b/${encodeURIComponent(biz)}/privacy?error=forbidden`);
  }
  return { actor, biz, contactId, org: scope.org, ctx: tenantContext(actor, [scope.org.id]), ip: await clientIp() };
}

/** Right to erasure (Art. 17). The person must be re-typed to confirm; irreversible. */
export async function eraseContactAction(form: FormData) {
  const a = await authorise(form);
  const typed = normalizeEmail(String(form.get('confirm') ?? ''));
  const ok = await withTenant(db(), a.ctx, async (tx) => {
    const [c] = rowsOf<{ email_normalized: string }>(await tx.execute(sql`
      SELECT email_normalized FROM contacts WHERE id = ${a.contactId} AND organization_id = ${a.org.id}`));
    if (!c || c.email_normalized !== typed) return false;
    const [r] = rowsOf<{ events_scrubbed: number }>(await tx.execute(sql`SELECT * FROM erase_contact(${a.org.id}, ${a.contactId})`));
    // The audit entry records that an erasure happened, not who the person was.
    await audit(tx, { groupId: a.actor.groupId, organizationId: a.org.id, actorUserId: a.actor.userId,
      action: 'privacy.erasure', entityType: 'contact', entityId: a.contactId, metadata: { eventsScrubbed: r?.events_scrubbed ?? 0 }, ip: a.ip });
    return true;
  });
  redirect(`/b/${a.biz}/privacy?${ok ? 'done=erased' : 'error=confirm'}`);
}

/** Right to object to direct marketing (Art. 21(3)): absolute, so suppress immediately. */
export async function objectAction(form: FormData) {
  const a = await authorise(form);
  await withTenant(db(), a.ctx, async (tx) => {
    const [c] = rowsOf<{ email_normalized: string }>(await tx.execute(sql`
      SELECT email_normalized FROM contacts WHERE id = ${a.contactId} AND organization_id = ${a.org.id}`));
    if (!c) return;
    await tx.execute(sql`
      INSERT INTO suppressions (group_id, organization_id, email_hash, reason)
      VALUES (${a.actor.groupId}, ${a.org.id}, sha256(convert_to(${c.email_normalized}, 'UTF8')), 'objection')
      ON CONFLICT (organization_id, email_hash) WHERE organization_id IS NOT NULL DO NOTHING`);
    await tx.execute(sql`UPDATE contacts SET status = 'suppressed' WHERE id = ${a.contactId} AND status = 'active'`);
    await tx.execute(sql`
      UPDATE messages SET status = 'blocked', blocked_reason = 'objection'
      WHERE organization_id = ${a.org.id} AND contact_id = ${a.contactId} AND status = 'queued'`);
    await audit(tx, { groupId: a.actor.groupId, organizationId: a.org.id, actorUserId: a.actor.userId,
      action: 'privacy.objection', entityType: 'contact', entityId: a.contactId, ip: a.ip });
  });
  redirect(`/b/${a.biz}/privacy?done=objection&email=${encodeURIComponent(String(form.get('email') ?? ''))}`);
}
