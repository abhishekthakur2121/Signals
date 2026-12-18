import type { ReactNode } from 'react';
import { Sidebar, Topbar } from '@/components/shell';
import { Empty } from '@/components/ui';
import { tenantContext } from '@/lib/auth/actor';
import { getOpenAlerts, listCampaignNames } from '@/lib/queries';
import { loadScope, roleLabel } from '@/lib/scope';

export default async function BizLayout({ children, params }: { children: ReactNode; params: Promise<{ biz: string }> }) {
  const { biz } = await params;
  const { actor, scope } = await loadScope(biz);
  // Alerts and quick search cover the businesses that are not archived.
  const allCtx = tenantContext(actor, actor.orgIds.filter((id) => !actor.directory.find((b) => b.id === id)?.archived));
  const [alerts, campaigns] = await Promise.all([getOpenAlerts(allCtx), listCampaignNames(allCtx)]);
  const slugOf = (id: string) => actor.directory.find((b) => b.id === id)?.slug ?? 'all';
  const color = (id: string) => actor.directory.find((b) => b.id === id)?.color ?? '#888';
  const businesses = actor.directory.map((b) => ({
    id: b.id, slug: b.slug, name: b.name, color: b.color, allowed: actor.orgIds.includes(b.id), archived: !!b.archived,
    initials: b.initials ?? null, logo: b.logoVersion ? `/api/businesses/${b.id}/logo?v=${b.logoVersion}` : null,
  }));
  const context = scope.kind === 'group' ? null : { name: scope.org.name, color: scope.org.color };

  return (
    <div className="app">
      <Sidebar alertCount={alerts.filter((a) => a.severity !== 'info').length} />
      <div className="main">
        <Topbar
          businesses={businesses}
          canGroup={!!actor.groupRole}
          alerts={alerts.map((a) => ({ severity: a.severity, title: a.title, target: a.target, orgColor: color(a.orgId) }))}
          user={{ name: actor.name, email: actor.email, roleLabel: roleLabel(actor, scope.kind === 'org' ? scope.org.id : undefined) }}
          context={context}
          rangeLabel="Last 30 days"
          campaigns={campaigns.map((c) => ({ id: c.id, name: c.name, biz: slugOf(c.orgId), color: color(c.orgId) }))}
        />
        <main className="content">
          {scope.kind === 'denied' ? (
            <div className="page">
              <div className="card" style={{ marginTop: 24 }}>
                <Empty icon="lock" title={`You don't have access to ${scope.org.name}`}
                  body={`${scope.org.name} data is only visible to its members. Nothing from ${scope.org.name} has been loaded. Ask a group administrator if you need access.`} />
              </div>
            </div>
          ) : children}
        </main>
      </div>
    </div>
  );
}
