import 'server-only';
import { rowsOf, withTenant, type OrgRole, type TenantContext } from '@signal/db';
import { sql } from 'drizzle-orm';
import { db } from './db';

export interface MemberRow {
  userId: string; name: string; email: string; role: OrgRole; active: boolean; accountDisabled: boolean;
  mfa: boolean; lastLogin: string | null; addedAt: string;
}
export interface GroupUserRow { userId: string; name: string; email: string; groupRole: string; mfa: boolean; lastLogin: string | null }
export interface InviteRow { id: string; email: string; role: OrgRole; invitedBy: string | null; createdAt: string; expiresAt: string; state: 'pending' | 'accepted' | 'revoked' | 'expired' }

/** Members of one business, the group-level users who can also open it, and recent invitations. */
export async function teamOverview(ctx: TenantContext, orgId: string, groupId: string) {
  return withTenant(db(), ctx, async (tx) => {
    const members = rowsOf<{
      user_id: string; name: string; email: string; role: OrgRole; deactivated_at: string | null; disabled_at: string | null;
      mfa_enabled_at: string | null; last_login: string | null; created_at: string;
    }>(await tx.execute(sql`
      SELECT u.id AS user_id, u.name, u.email, m.role, m.deactivated_at, u.disabled_at, u.mfa_enabled_at, m.created_at,
             (SELECT max(s.created_at) FROM sessions s WHERE s.user_id = u.id) AS last_login
      FROM memberships m JOIN users u ON u.id = m.user_id
      WHERE m.organization_id = ${orgId} AND u.group_id = ${groupId}
      ORDER BY (m.deactivated_at IS NOT NULL), array_position(ARRAY['owner','admin','analyst','member','viewer'], m.role), lower(u.name)`));
    const group = rowsOf<{ user_id: string; name: string; email: string; group_role: string; mfa_enabled_at: string | null; last_login: string | null }>(await tx.execute(sql`
      SELECT u.id AS user_id, u.name, u.email, u.group_role, u.mfa_enabled_at,
             (SELECT max(s.created_at) FROM sessions s WHERE s.user_id = u.id) AS last_login
      FROM users u WHERE u.group_id = ${groupId} AND u.group_role IS NOT NULL AND u.disabled_at IS NULL
      ORDER BY lower(u.name)`));
    const invites = rowsOf<{
      id: string; email: string; role: OrgRole; inviter: string | null; created_at: string; expires_at: string;
      accepted_at: string | null; revoked_at: string | null; expired: boolean;
    }>(await tx.execute(sql`
      SELECT i.id, i.email, i.role, u.name AS inviter, i.created_at, i.expires_at, i.accepted_at, i.revoked_at, i.expires_at <= now() AS expired
      FROM user_invites i LEFT JOIN users u ON u.id = i.invited_by
      WHERE i.organization_id = ${orgId} AND i.created_at > now() - interval '30 days'
      ORDER BY i.created_at DESC LIMIT 50`));
    const [org] = rowsOf<{ require_mfa: boolean }>(await tx.execute(sql`SELECT require_mfa FROM organizations WHERE id = ${orgId}`));
    return {
      requireMfa: !!org?.require_mfa,
      members: members.map((m): MemberRow => ({
        userId: m.user_id, name: m.name, email: m.email, role: m.role, active: !m.deactivated_at, accountDisabled: !!m.disabled_at,
        mfa: !!m.mfa_enabled_at, lastLogin: m.last_login, addedAt: m.created_at,
      })),
      groupUsers: group.map((g): GroupUserRow => ({ userId: g.user_id, name: g.name, email: g.email, groupRole: g.group_role, mfa: !!g.mfa_enabled_at, lastLogin: g.last_login })),
      invites: invites.map((i): InviteRow => ({
        id: i.id, email: i.email, role: i.role, invitedBy: i.inviter, createdAt: i.created_at, expiresAt: i.expires_at,
        state: i.accepted_at ? 'accepted' : i.revoked_at ? 'revoked' : i.expired ? 'expired' : 'pending',
      })),
    };
  });
}

export interface ApiKeyRow { id: string; name: string; prefix: string; scope: 'read' | 'write'; createdBy: string | null; createdAt: string; lastUsedAt: string | null; revokedAt: string | null }

export async function listApiKeys(ctx: TenantContext, orgId: string): Promise<ApiKeyRow[]> {
  return withTenant(db(), ctx, async (tx) => rowsOf<{
    id: string; name: string; prefix: string; scope: 'read' | 'write'; creator: string | null; created_at: string; last_used_at: string | null; revoked_at: string | null;
  }>(await tx.execute(sql`
    SELECT k.id, k.name, k.prefix, k.scope, u.name AS creator, k.created_at, k.last_used_at, k.revoked_at
    FROM api_keys k LEFT JOIN users u ON u.id = k.created_by
    WHERE k.organization_id = ${orgId}
    ORDER BY (k.revoked_at IS NOT NULL), k.created_at DESC LIMIT 100`)).map((k) => ({
    id: k.id, name: k.name, prefix: k.prefix, scope: k.scope, createdBy: k.creator, createdAt: k.created_at, lastUsedAt: k.last_used_at, revokedAt: k.revoked_at,
  })));
}

export interface WebhookRow {
  id: string; url: string; description: string | null; events: string[]; active: boolean; createdAt: string; rotatedAt: string | null;
  delivered: number; failed: number; pending: number; lastStatus: number | null; lastAt: string | null;
}
export interface DeliveryRow {
  id: string; eventType: string; eventId: string; status: string; attempts: number; lastStatusCode: number | null; lastError: string | null;
  createdAt: string; lastAttemptAt: string | null; nextAttemptAt: string; deliveredAt: string | null;
}

export async function listWebhooks(ctx: TenantContext, orgId: string): Promise<WebhookRow[]> {
  return withTenant(db(), ctx, async (tx) => rowsOf<{
    id: string; url: string; description: string | null; events: string[] | string; active: boolean; created_at: string; secret_rotated_at: string | null;
    delivered: number; failed: number; pending: number; last_status: number | null; last_at: string | null;
  }>(await tx.execute(sql`
    SELECT e.id, e.url, e.description, e.events, e.active, e.created_at, e.secret_rotated_at,
           count(d.id) FILTER (WHERE d.status = 'delivered' AND d.created_at > now() - interval '7 days')::int AS delivered,
           count(d.id) FILTER (WHERE d.status = 'failed' AND d.created_at > now() - interval '7 days')::int AS failed,
           count(d.id) FILTER (WHERE d.status IN ('pending', 'sending'))::int AS pending,
           (SELECT d2.last_status_code FROM webhook_deliveries d2 WHERE d2.organization_id = e.organization_id AND d2.endpoint_id = e.id
              AND d2.last_attempt_at IS NOT NULL ORDER BY d2.last_attempt_at DESC LIMIT 1) AS last_status,
           max(d.last_attempt_at) AS last_at
    FROM webhook_endpoints e
    LEFT JOIN webhook_deliveries d ON d.organization_id = e.organization_id AND d.endpoint_id = e.id
    WHERE e.organization_id = ${orgId}
    GROUP BY e.id ORDER BY e.created_at`)).map((e) => ({
    id: e.id, url: e.url, description: e.description, active: e.active, createdAt: e.created_at, rotatedAt: e.secret_rotated_at,
    events: Array.isArray(e.events) ? e.events : String(e.events).replace(/^\{|\}$/g, '').split(',').filter(Boolean),
    delivered: e.delivered, failed: e.failed, pending: e.pending, lastStatus: e.last_status, lastAt: e.last_at,
  })));
}

export async function listDeliveries(ctx: TenantContext, orgId: string, endpointId: string, limit = 100): Promise<DeliveryRow[]> {
  return withTenant(db(), ctx, async (tx) => rowsOf<{
    id: string; event_type: string; event_id: string; status: string; attempts: number; last_status_code: number | null; last_error: string | null;
    created_at: string; last_attempt_at: string | null; next_attempt_at: string; delivered_at: string | null;
  }>(await tx.execute(sql`
    SELECT id, event_type, event_id, status, attempts, last_status_code, last_error, created_at, last_attempt_at, next_attempt_at, delivered_at
    FROM webhook_deliveries WHERE organization_id = ${orgId} AND endpoint_id = ${endpointId}
    ORDER BY created_at DESC LIMIT ${limit}`)).map((d) => ({
    id: d.id, eventType: d.event_type, eventId: d.event_id, status: d.status, attempts: d.attempts, lastStatusCode: d.last_status_code,
    lastError: d.last_error, createdAt: d.created_at, lastAttemptAt: d.last_attempt_at, nextAttemptAt: d.next_attempt_at, deliveredAt: d.delivered_at,
  })));
}
