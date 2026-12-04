import { withTenant } from '@signal/db';
import { CURRENT_RULESET } from '@signal/engagement';
import { NextResponse } from 'next/server';
import { audit } from '@/lib/audit';
import { getActor, tenantContext } from '@/lib/auth/actor';
import { can } from '@/lib/auth/permissions';
import { clientIp } from '@/lib/auth/request';
import { toCsv } from '@/lib/csv';
import { db } from '@/lib/db';
import { getCampaignReport } from '@/lib/queries';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Aggregate campaign report as CSV (no recipient-level data). Requires 'export'; audited. */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const actor = await getActor();
  if (!actor) return NextResponse.json({ error: 'unauthenticated' }, { status: 401 });
  const { id } = await params;
  if (!UUID.test(id) || actor.orgIds.length === 0) return NextResponse.json({ error: 'not_found' }, { status: 404 });

  const ctx = tenantContext(actor, actor.orgIds);
  const c = await getCampaignReport(ctx, id);
  if (!c) return NextResponse.json({ error: 'not_found' }, { status: 404 });
  if (!can(actor, c.orgId, 'export')) return NextResponse.json({ error: 'forbidden' }, { status: 403 });

  const t = c.totals;
  const summary: [string, unknown][] = [
    ['campaign', c.name], ['status', c.status], ['sending_domain', c.domain], ['sender_mailbox', c.mailbox],
    ['recipients', c.recipients], ['blocked_pre_send', c.blocked], ['attempted', t.sent], ['accepted_by_server', t.delivered],
    ['hard_bounces', t.hard], ['soft_bounces', t.soft], ['raw_opens_indicative', t.rawOpens], ['est_human_opens', t.humanOpens],
    ['machine_opens', t.machineOpens], ['raw_clicks', t.rawClicks], ['likely_human_clicks', t.human], ['automated_clicks', t.auto],
    ['uncertain_clicks', t.unc], ['unknown_clicks', t.unknown], ['unique_likely_human_clickers', c.uniqHuman],
    ['replies', t.replies], ['unsubscribes', t.unsubs], ['complaints', t.complaints], ['classification_ruleset', `v${CURRENT_RULESET.version}`],
  ];
  const csv = toCsv(['metric', 'value'], summary) + '\r\n' + toCsv(
    ['link', 'url', 'honeypot', 'raw_clicks', 'likely_human_clicks', 'unique_human_clickers', 'automated_pct', 'first_clicks', 'repeat_clicks'],
    c.links.map((l) => [l.label, l.url, l.honeypot, l.raw, l.human, l.uniq, l.autoPct, l.first, l.repeat]),
  );

  const ip = await clientIp();
  await withTenant(db(), { ...ctx, orgIds: [c.orgId] }, (tx) =>
    audit(tx, { groupId: actor.groupId, organizationId: c.orgId, actorUserId: actor.userId, action: 'campaign.exported_csv', entityType: 'campaign', entityId: c.id, ip }));

  const file = `${c.name.replace(/[^a-z0-9]+/gi, '-').toLowerCase().slice(0, 60)}-report.csv`;
  return new NextResponse(csv, {
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="${file}"`,
      'Cache-Control': 'no-store',
    },
  });
}
