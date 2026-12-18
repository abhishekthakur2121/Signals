import Link from 'next/link';
import { BizDot, Card, Empty, Icon, fmt } from '@/components/ui';
import { can } from '@/lib/auth/permissions';
import { ago, FORBIDDEN } from '@/lib/org';
import { loadDataScope } from '@/lib/scope';
import { FORMAT_LABEL, listTemplates } from '@/lib/templates';

export default async function TemplatesPage({ params }: { params: Promise<{ biz: string }> }) {
  const { biz } = await params;
  const s = await loadDataScope(biz);
  if (!s) return null;
  if (s.scope.kind !== 'org') {
    return (
      <div className="page"><div className="ph"><div><div className="crumb">All businesses</div><h1>Templates</h1></div></div>
        <Card title="Choose a business" sub="Each business has its own email templates.">
          <div className="filters">{s.scope.businesses.map((b) => <Link key={b.id} className="btn" href={`/b/${b.slug}/templates`}><BizDot color={b.color} />{b.name}</Link>)}</div>
        </Card></div>
    );
  }
  const org = s.scope.org;
  if (!can(s.actor, org.id, 'view_aggregates')) return <div className="page"><div className="card"><Empty icon="lock" title="No access" body={FORBIDDEN} /></div></div>;
  const canEdit = can(s.actor, org.id, 'edit');
  const rows = await listTemplates(s.ctx, org.id);

  return (
    <div className="page">
      <div className="ph">
        <div><div className="crumb"><BizDot color={org.color} />{org.name}<Icon n="chevR" s={12} />Templates</div><h1>Templates</h1></div>
        {canEdit && <div style={{ marginLeft: 'auto' }}><Link className="btn primary" href={`/b/${biz}/templates/new`}><Icon n="plus" s={14} />New template</Link></div>}
      </div>
      <Card pad={false}>
        {rows.length ? (
          <div className="scroll-x"><table className="t">
            <thead><tr><th>Name</th><th>Subject</th><th>Format</th><th className="r">Version</th><th className="r">Used by campaigns</th><th>Last changed</th></tr></thead>
            <tbody>{rows.map((t) => (
              <tr key={t.id} className="row-link">
                <td><Link className="stretch" href={`/b/${biz}/templates/${t.id}`} style={{ fontWeight: 500, color: 'var(--text)' }}>{t.name}</Link></td>
                <td className="faint">{t.subject}</td>
                <td>{FORMAT_LABEL[t.format]}</td>
                <td className="r">v{t.version}</td>
                <td className="r">{fmt(t.campaigns)}</td>
                <td className="faint">{ago(t.updatedAt)}</td>
              </tr>
            ))}</tbody>
          </table></div>
        ) : (
          <Empty icon="template" title="No templates yet" body="A template is the email a campaign sends. Start with a short plain-text email: it reads like a personal note."
            action={canEdit ? <Link className="btn primary" href={`/b/${biz}/templates/new`}><Icon n="plus" s={14} />New template</Link> : undefined} />
        )}
      </Card>
    </div>
  );
}
