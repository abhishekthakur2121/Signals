import 'server-only';
import { createHash } from 'node:crypto';
import { rowsOf, withTenant, type OrgRole } from '@signal/db';
import { sql } from 'drizzle-orm';
import { db } from './db';

export interface OpenInvite {
  id: string; orgId: string; groupId: string; orgName: string; email: string; role: OrgRole;
  inviter: string | null; expiresAt: string;
  /** An account with this email already exists in the group (they confirm with their password). */
  existingUserId: string | null;
}

const TOKEN = /^[A-Za-z0-9_-]{43}$/;
export const inviteTokenHash = (token: string) => createHash('sha256').update(token).digest('hex');

/** Looks up an open (not used, not withdrawn, not expired) invitation by its raw token. */
export async function findOpenInvite(token: string): Promise<OpenInvite | null> {
  if (!TOKEN.test(token)) return null;
  const hash = inviteTokenHash(token);
  const [r] = await withTenant(db(), { userId: null, groupId: null, orgIds: [] }, async (tx) =>
    rowsOf<{ invite_id: string; organization_id: string; group_id: string }>(await tx.execute(sql`SELECT * FROM resolve_invite(decode(${hash}, 'hex'))`)));
  if (!r) return null;
  return withTenant(db(), { userId: null, groupId: r.group_id, orgIds: [r.organization_id] }, async (tx) => {
    const [i] = rowsOf<{ email: string; role: OrgRole; org_name: string; inviter: string | null; expires_at: string }>(await tx.execute(sql`
      SELECT i.email, i.role, o.name AS org_name, u.name AS inviter, i.expires_at
      FROM user_invites i JOIN organizations o ON o.id = i.organization_id LEFT JOIN users u ON u.id = i.invited_by
      WHERE i.organization_id = ${r.organization_id} AND i.id = ${r.invite_id}`));
    if (!i) return null;
    const [u] = rowsOf<{ id: string; group_id: string }>(await tx.execute(sql`SELECT id, group_id FROM users WHERE lower(email) = lower(${i.email})`));
    if (u && u.group_id !== r.group_id) return null;
    return {
      id: r.invite_id, orgId: r.organization_id, groupId: r.group_id, orgName: i.org_name, email: i.email, role: i.role,
      inviter: i.inviter, expiresAt: i.expires_at, existingUserId: u?.id ?? null,
    };
  });
}
