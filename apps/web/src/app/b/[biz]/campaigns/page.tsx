import Link from 'next/link';
import { Pager } from '@/components/pager';
import { BizDot, Card, Empty, Icon, fmt } from '@/components/ui';
import { fmtCount, pageHref } from '@/lib/paging';
import { CAMPAIGN_STATUSES, listCampaigns } from '@/lib/queries';
import { loadDataScope } from '@/lib/scope';

const STATUS_PILL: Record<string, string> = { paused: 'warn', sending: 'ok', cancelled: 'fail' };

export default async function CampaignsPage({ params, searchParams }: {
  params: Promise<{ biz: string }>;
  searchParams: Promise<{ q?: string; status?: string; cursor?: string; dir?: string }>;
}) {
  const { biz } = await params;
  const sp = await searchParams;
  const s = await loadDataScope(biz);
  if (!s) return null;
  const q = sp.q?.trim().slice(0, 100) || undefined;
  const status = (CAMPAIGN_STATUSES as readonly string[]).includes(sp.status ?? '') ? sp.status : undefined;
  const { rows, next, prev, total } = await listCampaigns(s.ctx, { q, status, cursor: sp.cursor, dir: sp.dir === 'prev' ? 'prev' : 'next' });
  const org = (id: string) => s.actor.directory.find((b) => b.id === id);
  const path = `/b/${biz}/campaigns`;
  const qs = (patch: Record<string, string | undefined>) => pageHref(path, { q, status, ...patch });
  const pageAt = (cursor: string, dir: 'next' | 'prev') => pageHref(path, { q, status, cursor, dir: dir === 'prev' ? 'prev' : undefined });
  return (
    <div className="page">
      <div className="ph"><div><div className="crumb">Campaigns</div><h1>Campaigns</h1></div>
        <div style={{ marginLeft: 'auto' }}><Link className="btn primary" href={`/b/${biz}/campaigns/new`}><Icon n="plus" s={14} />New campaign</Link></div></div>
      <div className="filters" role="tablist" aria-label="Campaign status">
        <Link role="tab" aria-selected={!status} className={`chip ${!status ? 'on' : ''}`} href={qs({ status: undefined })}>All</Link>
        {CAMPAIGN_STATUSES.map((st) => (
          <Link key={st} role="tab" aria-selected={status === st} className={`chip ${status === st ? 'on' : ''}`} href={qs({ status: st })} style={{ textTransform: 'capitalize' }}>{st}</Link>
        ))}
        <form method="get" style={{ marginLeft: 'auto', display: 'flex', gap: 6 }}>
          {status && <input type="hidden" name="status" value={status} />}
          <input className="input" name="q" defaultValue={q ?? ''} placeholder="Campaign name" aria-label="Search campaigns" style={{ width: 220 }} />
          <button className="btn" type="submit"><Icon n="search" s={14} />Search</button>
        </form>
      </div>
      <Card pad={false} title={`${fmtCount(total)} ${total.n === 1 ? 'campaign' : 'campaigns'}`} sub={total.n > rows.length ? 'Newest first, 50 per page.' : undefined}>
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
        ) : q || status
          ? <Empty title="No campaigns match" body="Try another status or clear the search." />
          : <Empty title="No campaigns" body="Create a template and a sending mailbox, then start your first campaign." />}
        <Pager prev={prev} next={next} href={pageAt} first={sp.cursor && !prev ? qs({}) : null} />
      </Card>
    </div>
  );
}
