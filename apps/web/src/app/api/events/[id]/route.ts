import { withTenant } from '@signal/db';
import { NextResponse } from 'next/server';
import { audit } from '@/lib/audit';
import { getActor, tenantContext } from '@/lib/auth/actor';
import { can } from '@/lib/auth/permissions';
import { clientIp } from '@/lib/auth/request';
import { db } from '@/lib/db';
import { getEventDetail } from '@/lib/queries';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NO_STORE = { 'Cache-Control': 'no-store' };

/** Event inspector data. Recipient-level: requires view_recipients on the event's business; audited. */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const actor = await getActor();
  if (!actor) return NextResponse.json({ error: 'unauthenticated' }, { status: 401, headers: NO_STORE });
  const { id } = await params;
  if (!UUID.test(id)) return NextResponse.json({ error: 'not_found' }, { status: 404, headers: NO_STORE });
  if (actor.orgIds.length === 0) return NextResponse.json({ error: 'not_found' }, { status: 404, headers: NO_STORE });

  const ip = await clientIp();
  const result = await withTenant(db(), tenantContext(actor, actor.orgIds), async (tx) => {
    const d = await getEventDetail(tx, id);
    if (!d) return { status: 404 as const };
    if (!can(actor, d.orgId, 'view_recipients')) return { status: 403 as const };
    await audit(tx, { groupId: actor.groupId, organizationId: d.orgId, actorUserId: actor.userId,
      action: 'event.inspected', entityType: 'raw_event', entityId: id, ip });
    const { orgId: _o, ...body } = d;
    return { status: 200 as const, body };
  });
  if (result.status !== 200) return NextResponse.json({ error: result.status === 404 ? 'not_found' : 'forbidden' }, { status: result.status, headers: NO_STORE });
  return NextResponse.json(result.body, { headers: NO_STORE });
}
