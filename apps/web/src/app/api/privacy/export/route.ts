import { withTenant } from '@signal/db';
import { NextResponse } from 'next/server';
import { audit } from '@/lib/audit';
import { getActor, tenantContext } from '@/lib/auth/actor';
import { can, resolveScope } from '@/lib/auth/permissions';
import { clientIp } from '@/lib/auth/request';
import { db } from '@/lib/db';
import { exportContactData } from '@/lib/privacy';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Subject access request export (UK GDPR Art. 15) as a JSON download. Requires 'manage'; audited. */
export async function GET(req: Request) {
  const actor = await getActor();
  if (!actor) return NextResponse.json({ error: 'unauthenticated' }, { status: 401 });
  const u = new URL(req.url);
  const biz = u.searchParams.get('biz') ?? '';
  const contactId = u.searchParams.get('contact') ?? '';
  const scope = resolveScope(actor, biz);
  if (scope.kind !== 'org' || !UUID.test(contactId)) return NextResponse.json({ error: 'not_found' }, { status: 404 });
  if (!can(actor, scope.org.id, 'manage')) return NextResponse.json({ error: 'forbidden' }, { status: 403 });

  const ip = await clientIp();
  const data = await withTenant(db(), tenantContext(actor, [scope.org.id]), async (tx) => {
    const d = await exportContactData(tx, scope.org.id, contactId);
    if (d) {
      await audit(tx, { groupId: actor.groupId, organizationId: scope.org.id, actorUserId: actor.userId,
        action: 'privacy.access_export', entityType: 'contact', entityId: contactId, ip });
    }
    return d;
  });
  if (!data) return NextResponse.json({ error: 'not_found' }, { status: 404 });
  return new NextResponse(JSON.stringify({ business: scope.org.name, ...data }, null, 2), {
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Disposition': `attachment; filename="subject-access-${contactId}.json"`,
      'Cache-Control': 'no-store',
    },
  });
}
