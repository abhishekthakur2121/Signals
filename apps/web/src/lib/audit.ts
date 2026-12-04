import 'server-only';
import { auditLog, type Tx } from '@signal/db';

export interface AuditEntry {
  groupId: string;
  organizationId: string | null;
  actorUserId: string | null;
  action: string;
  entityType?: string;
  entityId?: string;
  metadata?: Record<string, unknown>;
  ip?: string | null;
}

/** Append-only audit record. Must be called inside withTenant (RLS checks the org is in scope). */
export async function audit(tx: Tx, e: AuditEntry): Promise<void> {
  await tx.insert(auditLog).values({
    groupId: e.groupId,
    organizationId: e.organizationId,
    actorUserId: e.actorUserId,
    action: e.action,
    entityType: e.entityType ?? null,
    entityId: e.entityId ?? null,
    metadata: e.metadata ?? {},
    ip: e.ip ?? null,
  });
}
