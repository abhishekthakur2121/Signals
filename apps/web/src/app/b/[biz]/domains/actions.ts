'use server';

import { rowsOf, withTenant } from '@signal/db';
import { sql } from 'drizzle-orm';
import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { audit } from '@/lib/audit';
import { db } from '@/lib/db';
import { opt, orgAction, str, UUID } from '@/lib/org';

const ADDRESS = /^([a-z0-9._%+-]{1,64})@((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63})$/;
const SMTP_REF = /^[A-Z][A-Z0-9_]{0,63}$/;
const back = (biz: string, q: string) => `/b/${biz}/domains?${q}`;

export async function addMailboxAction(form: FormData) {
  const a = await orgAction(form, 'manage', 'domains');
  const address = str(form, 'address', 320).toLowerCase();
  const name = str(form, 'display_name', 120).replace(/[\r\n"<>]/g, '');
  const limit = Math.round(Number(str(form, 'daily_limit') || '30'));
  const smtpRef = opt(form, 'smtp_ref', 64)?.toUpperCase() ?? null;
  const m = ADDRESS.exec(address);
  if (!m || !name) redirect(back(a.biz, 'error=address'));
  if (!(limit >= 1 && limit <= 5000)) redirect(back(a.biz, 'error=limit'));
  if (smtpRef && !SMTP_REF.test(smtpRef)) redirect(back(a.biz, 'error=smtp_ref'));
  const domain = m[2]!;

  const outcome = await withTenant(db(), a.ctx, async (tx) => {
    // Domains are unique across all businesses. ON CONFLICT DO NOTHING + a scoped read tells us whether
    // the existing row is ours (visible under RLS) or another business's (invisible), without revealing which.
    await tx.execute(sql`INSERT INTO sending_domains (organization_id, domain) VALUES (${a.org.id}, ${domain}) ON CONFLICT (domain) DO NOTHING`);
    const [d] = rowsOf<{ id: string }>(await tx.execute(sql`SELECT id FROM sending_domains WHERE organization_id = ${a.org.id} AND domain = ${domain}`));
    if (!d) return 'domain_taken' as const;
    const [mb] = rowsOf<{ id: string }>(await tx.execute(sql`
      INSERT INTO mailboxes (organization_id, domain_id, address, display_name, provider, daily_limit, smtp_ref)
      VALUES (${a.org.id}, ${d.id}, ${address}, ${name}, 'smtp', ${limit}, ${smtpRef})
      ON CONFLICT (address) DO NOTHING RETURNING id`));
    if (!mb) return 'address_taken' as const;
    await audit(tx, { groupId: a.actor.groupId, organizationId: a.org.id, actorUserId: a.actor.userId, action: 'mailbox.create', entityType: 'mailbox', entityId: mb.id, metadata: { address, dailyLimit: limit, smtpRef }, ip: a.ip });
    return 'ok' as const;
  });
  if (outcome !== 'ok') redirect(back(a.biz, `error=${outcome}`));
  revalidatePath(`/b/${a.biz}/domains`);
  redirect(back(a.biz, 'done=added'));
}

export async function toggleMailboxAction(form: FormData) {
  const a = await orgAction(form, 'manage', 'domains');
  const id = str(form, 'mailbox');
  if (!UUID.test(id)) redirect(back(a.biz, ''));
  await withTenant(db(), a.ctx, async (tx) => {
    // Only flips between active and paused. 'restricted' / 'disconnected' are set by the system and need a look first.
    const [r] = rowsOf<{ status: string }>(await tx.execute(sql`
      UPDATE mailboxes SET status = CASE status WHEN 'active' THEN 'paused' ELSE 'active' END,
        -- Resuming after an auto-pause: safety rates start counting again from now.
        safety_reset_at = CASE WHEN status = 'paused' AND paused_reason IS NOT NULL THEN now() ELSE safety_reset_at END,
        paused_reason = NULL
      WHERE organization_id = ${a.org.id} AND id = ${id} AND status IN ('active', 'paused') RETURNING status`));
    if (r) await audit(tx, { groupId: a.actor.groupId, organizationId: a.org.id, actorUserId: a.actor.userId, action: r.status === 'paused' ? 'mailbox.pause' : 'mailbox.resume', entityType: 'mailbox', entityId: id, ip: a.ip });
  });
  revalidatePath(`/b/${a.biz}/domains`);
  redirect(back(a.biz, ''));
}

export async function updateMailboxAction(form: FormData) {
  const a = await orgAction(form, 'manage', 'domains');
  const id = str(form, 'mailbox');
  const limit = Math.round(Number(str(form, 'daily_limit')));
  const smtpRef = opt(form, 'smtp_ref', 64)?.toUpperCase() ?? null;
  if (!UUID.test(id)) redirect(back(a.biz, ''));
  if (!(limit >= 1 && limit <= 5000)) redirect(back(a.biz, 'error=limit'));
  if (smtpRef && !SMTP_REF.test(smtpRef)) redirect(back(a.biz, 'error=smtp_ref'));
  await withTenant(db(), a.ctx, async (tx) => {
    const [r] = rowsOf<{ id: string }>(await tx.execute(sql`
      UPDATE mailboxes SET daily_limit = ${limit}, smtp_ref = ${smtpRef} WHERE organization_id = ${a.org.id} AND id = ${id} RETURNING id`));
    if (r) await audit(tx, { groupId: a.actor.groupId, organizationId: a.org.id, actorUserId: a.actor.userId, action: 'mailbox.update', entityType: 'mailbox', entityId: id, metadata: { dailyLimit: limit, smtpRef }, ip: a.ip });
  });
  revalidatePath(`/b/${a.biz}/domains`);
  redirect(back(a.biz, 'done=saved'));
}
