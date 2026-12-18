'use server';

import { loginAttempts, rowsOf, users, withTenant } from '@signal/db';
import { eq, sql } from 'drizzle-orm';
import { redirect } from 'next/navigation';
import { audit } from '@/lib/audit';
import { hashPassword, passwordProblems, verifyPassword } from '@/lib/auth/password';
import { clientIp } from '@/lib/auth/request';
import { db } from '@/lib/db';
import { findOpenInvite } from '@/lib/invites';

export interface AcceptState { error?: string }

const MAX_FAILS_PER_ACCOUNT = 5;
const LOCK_MINUTES = 15;

export async function acceptInviteAction(_prev: AcceptState, form: FormData): Promise<AcceptState> {
  const token = String(form.get('token') ?? '');
  const inv = await findOpenInvite(token);
  if (!inv) return { error: 'This invitation is no longer valid. It may have been used, withdrawn or expired. Ask for a new one.' };
  const ip = await clientIp();
  const password = String(form.get('password') ?? '').slice(0, 256);

  let userId = inv.existingUserId;
  let passwordHash: string | null = null;
  let name = '';
  if (userId) {
    // Existing account: adding a business needs their current password (no session is created here).
    const [u] = await db().select().from(users).where(eq(users.id, userId)).limit(1);
    const locked = !!u?.lockedUntil && u.lockedUntil > new Date();
    const ok = !!u && !u.disabledAt && !locked && (await verifyPassword(u.passwordHash, password));
    await db().insert(loginAttempts).values({ emailLower: inv.email.toLowerCase(), ip, success: ok });
    if (!ok) {
      if (u && !locked) {
        const fails = u.failedLogins + 1;
        await db().update(users)
          .set(fails >= MAX_FAILS_PER_ACCOUNT ? { failedLogins: 0, lockedUntil: sql`now() + make_interval(mins => ${LOCK_MINUTES})` } : { failedLogins: fails })
          .where(eq(users.id, u.id));
      }
      return { error: 'That password is not right, or the account is temporarily locked.' };
    }
  } else {
    name = String(form.get('name') ?? '').trim().replace(/\s+/g, ' ').slice(0, 120);
    if (name.length < 2) return { error: 'Enter your name.' };
    const problem = passwordProblems(password);
    if (problem) return { error: problem };
    if (password !== String(form.get('confirm') ?? '')) return { error: 'The two passwords do not match.' };
    passwordHash = await hashPassword(password);
  }

  const done = await withTenant(db(), { userId: null, groupId: inv.groupId, orgIds: [inv.orgId] }, async (tx) => {
    // Claim the invitation first: this UPDATE succeeds once, so the link can only ever be used once.
    const claimed = rowsOf(await tx.execute(sql`
      UPDATE user_invites SET accepted_at = now()
      WHERE organization_id = ${inv.orgId} AND id = ${inv.id} AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > now()
      RETURNING id`));
    if (claimed.length === 0) return false;
    if (!userId) {
      const [u] = rowsOf<{ id: string }>(await tx.execute(sql`
        INSERT INTO users (group_id, email, name, password_hash) VALUES (${inv.groupId}, ${inv.email}, ${name}, ${passwordHash})
        RETURNING id`));
      userId = u!.id;
    }
    const [by] = rowsOf<{ invited_by: string | null }>(await tx.execute(sql`SELECT invited_by FROM user_invites WHERE id = ${inv.id}`));
    await tx.execute(sql`
      INSERT INTO memberships (user_id, organization_id, role, invited_by) VALUES (${userId}, ${inv.orgId}, ${inv.role}, ${by?.invited_by ?? null})
      ON CONFLICT (user_id, organization_id) DO UPDATE SET role = EXCLUDED.role, deactivated_at = NULL, invited_by = EXCLUDED.invited_by`);
    await tx.execute(sql`UPDATE user_invites SET accepted_user_id = ${userId} WHERE id = ${inv.id}`);
    await audit(tx, {
      groupId: inv.groupId, organizationId: inv.orgId, actorUserId: userId, action: 'user.invite_accepted', entityType: 'user', entityId: userId,
      metadata: { email: inv.email, role: inv.role, newAccount: !inv.existingUserId }, ip,
    });
    return true;
  });
  if (!done) return { error: 'This invitation is no longer valid. Ask for a new one.' };
  redirect('/login?invited=1');
}
