import Link from 'next/link';
import { BizDot, Card, Empty, Icon, fmt } from '@/components/ui';
import { listCampaigns } from '@/lib/queries';
import { loadDataScope } from '@/lib/scope';

const STATUS_PILL: Record<string, string> = { paused: 'warn', sending: 'ok', cancelled: 'fail' };

export default async function CampaignsPage({ params }: { params: Promise<{ biz: string }> }) {
  const { biz } = await params;
  const s = await loadDataScope(biz);
  if (!s) return null;
  const rows = await listCampaigns(s.ctx);
  const org = (id: string) => s.actor.directory.find((b) => b.id === id);
  return (
    <div className="page">
      <div className="ph"><div><div className="crumb">Campaigns</div><h1>Campaigns</h1></div>
        <div style={{ marginLeft: 'auto' }}><Link className="btn primary" href={`/b/${biz}/campaigns/new`}><Icon n="plus" s={14} />New campaign</Link></div></div>
      <Card pad={false}>
        {rows.length ? (
          <div className="scroll-x"><table className="t">
            <thead><tr><th>Campaign</th><th>Business</th><th>Status</th><th className="r">Recipients</th><th className="r">Delivered</th><th className="r">Genuine clicks</th><th className="r faint">Raw clicks</th></tr></thead>
            <tbody>{rows.map((r) => {
              const b = org(r.orgId);
              return (
                <tr key={r.id} className="row-link">
                  <td><Link className="stretch" href={`/b/${biz}/campaigns/${r.id}`} style={{ fontWeight: 500, color: 'var(--text)' }}>{r.name}</Link></td>
                  <td><span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>{b && <BizDot color={b.color} />}{b?.name}</span></td>
                  <td><span className={`pill ${STATUS_PILL[r.status] ?? ''}`} style={{ textTransform: 'capitalize' }}>{r.status}</span></td>
                  <td className="r">{fmt(r.recipients)}</td><td className="r">{fmt(r.delivered)}</td>
                  <td className="r" style={{ color: 'var(--human)', fontWeight: 600 }}>{fmt(r.human)}</td><td className="r faint">{fmt(r.rawClicks)}</td>
                </tr>
              );
            })}</tbody>
          </table></div>
        ) : <Empty title="No campaigns" body="Create a template and a sending mailbox, then start your first campaign." />}
      </Card>
    </div>
  );
}
