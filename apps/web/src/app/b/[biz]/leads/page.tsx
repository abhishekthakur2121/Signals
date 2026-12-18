import Link from 'next/link';
import { Pager } from '@/components/pager';
import { BizDot, Card, Empty, Icon, fmt } from '@/components/ui';
import { can } from '@/lib/auth/permissions';
import { listLeads, STATUS_LABEL, type LeadStatus } from '@/lib/leads';
import { ago } from '@/lib/org';
import { fmtCount, fmtTab, pageHref } from '@/lib/paging';
import { loadDataScope } from '@/lib/scope';

const TABS: { key: string; label: string }[] = [
  { key: 'new', label: 'New' }, { key: 'contacted', label: 'Contacted' }, { key: 'qualified', label: 'Qualified' },
  { key: 'won', label: 'Won' }, { key: 'lost', label: 'Lost' }, { key: 'engaged', label: 'Warming up' }, { key: 'all', label: 'All' },
];
const STATUS_PILL: Record<string, string> = { new: 'warn', qualified: 'ok', won: 'ok', lost: 'fail' };

export default async function LeadsPage({ params, searchParams }: {
  params: Promise<{ biz: string }>;
  searchParams: Promise<{ status?: string; owner?: string; source?: string; q?: string; cursor?: string; dir?: string }>;
}) {
  const { biz } = await params;
  const sp = await searchParams;
  const s = await loadDataScope(biz);
  if (!s) return null;
  const allowed = s.scope.orgIds.filter((id) => can(s.actor, id, 'work_leads'));
  const org = s.scope.kind === 'org' ? s.scope.org : null;

  const head = (
    <div className="ph">
      <div><div className="crumb">{org ? <><BizDot color={org.color} />{org.name}</> : 'All businesses'}<Icon n="chevR" s={12} />Leads</div><h1>Leads</h1></div>
      {org && can(s.actor, org.id, 'manage') && (
        <div style={{ marginLeft: 'auto' }}><Link className="btn" href={`/b/${biz}/leads/setup`}><Icon n="settings" s={14} />Owners, scoring & website forms</Link></div>
      )}
    </div>
  );
  if (allowed.length === 0) {
    return <div className="page">{head}<div className="card"><Empty icon="lock" title="Leads need a sales or admin role" body="Ask an owner or admin of this business to give you the Member, Analyst or Admin role." /></div></div>;
  }

  const status = TABS.some((t) => t.key === sp.status) ? sp.status! : 'new';
  const q = sp.q?.trim().slice(0, 100) || undefined;
  const { rows, counts, total, next, prev } = await listLeads({ ...s.ctx, orgIds: allowed }, {
    status, owner: sp.owner, source: sp.source, q, mineEmail: s.actor.email, cursor: sp.cursor, dir: sp.dir === 'prev' ? 'prev' : 'next',
  });
  const allCount = Object.values(counts).reduce((x, c) => ({ n: x.n + c.n, exact: x.exact && c.exact }), { n: 0, exact: true });
  // Changing a filter goes back to the first page; paging keeps every filter.
  const qs = (patch: Record<string, string | undefined>) => pageHref(`/b/${biz}/leads`, { status, owner: sp.owner, source: sp.source, q, ...patch });
  const pageAt = (cursor: string, dir: 'next' | 'prev') => pageHref(`/b/${biz}/leads`, { status, owner: sp.owner, source: sp.source, q, cursor, dir: dir === 'prev' ? 'prev' : undefined });
  const bizOf = (id: string) => s.actor.directory.find((b) => b.id === id);

  return (
    <div className="page">
      {head}
      <div className="banner info">
        <Icon n="info" s={14} />
        <span>A contact becomes a lead only from <b>genuine</b> engagement (a real person clicking, replying or filling in your website form). Clicks by email scanners and bots, including the hidden trap link, never score. New leads are shared between owners in turn and each owner is emailed straight away.</span>
      </div>

      <div className="filters" role="tablist" aria-label="Lead status">
        {TABS.map((t) => (
          <Link key={t.key} role="tab" aria-selected={status === t.key} className={`chip ${status === t.key ? 'on' : ''}`} href={qs({ status: t.key })}>
            {t.label}<span className="n">{fmtTab(t.key === 'all' ? allCount : counts[t.key])}</span>
          </Link>
        ))}
      </div>

      <div className="filters">
        <Link className={`chip ${!sp.owner ? 'on' : ''}`} href={qs({ owner: undefined })}>Everyone</Link>
        <Link className={`chip ${sp.owner === 'mine' ? 'on' : ''}`} href={qs({ owner: 'mine' })}>Mine</Link>
        <Link className={`chip ${sp.owner === 'unassigned' ? 'on' : ''}`} href={qs({ owner: 'unassigned' })}>No owner</Link>
        <span style={{ width: 8 }} />
        <Link className={`chip ${!sp.source ? 'on' : ''}`} href={qs({ source: undefined })}>All sources</Link>
        <Link className={`chip ${sp.source === 'outbound' ? 'on' : ''}`} href={qs({ source: 'outbound' })}>Outbound</Link>
        <Link className={`chip ${sp.source === 'inbound' ? 'on' : ''}`} href={qs({ source: 'inbound' })}>Inbound</Link>
        <form method="get" style={{ marginLeft: 'auto', display: 'flex', gap: 6 }}>
          <input type="hidden" name="status" value={status} />
          {sp.owner && <input type="hidden" name="owner" value={sp.owner} />}
          {sp.source && <input type="hidden" name="source" value={sp.source} />}
          <input className="input" name="q" defaultValue={q ?? ''} placeholder="Name, email or company" aria-label="Search leads" style={{ width: 220 }} />
          <button className="btn" type="submit"><Icon n="search" s={14} />Search</button>
        </form>
      </div>

      <Card pad={false} title={`${fmtCount(total)} ${total.n === 1 ? 'lead' : 'leads'}`} sub={total.n > rows.length ? 'Highest score first, 50 per page.' : undefined}>
        {rows.length ? (
          <div className="scroll-x"><table className="t">
            <thead><tr>
              <th>Person</th>{!org && <th>Business</th>}<th className="r">Score</th><th>Status</th><th>Owner</th><th>Source</th>
              <th className="r">Genuine clicks</th><th className="r">Replies</th><th className="r faint">Bot clicks ignored</th><th>Last activity</th>
            </tr></thead>
            <tbody>{rows.map((r) => {
              const b = bizOf(r.orgId);
              const name = [r.firstName, r.lastName].filter(Boolean).join(' ') || r.email;
              return (
                <tr key={r.id} className="row-link">
                  <td>
                    <Link className="stretch" href={`/b/${b?.slug ?? biz}/leads/${r.id}`} style={{ fontWeight: 500, color: 'var(--text)' }}>{name}</Link>
                    <div className="faint" style={{ fontSize: 11.5 }}>{r.company ? `${r.company} · ` : ''}{r.email}</div>
                  </td>
                  {!org && <td><span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>{b && <BizDot color={b.color} />}{b?.name}</span></td>}
                  <td className="r"><span className={`score ${r.hot ? 'hot' : r.score >= 30 ? 'warm' : ''}`} title={r.hot ? 'Hot lead' : undefined}>{r.score}</span></td>
                  <td><span className={`pill ${STATUS_PILL[r.status] ?? ''}`}>{STATUS_LABEL[r.status as LeadStatus]}</span></td>
                  <td>{r.ownerName ?? <span className="faint">No owner</span>}</td>
                  <td style={{ textTransform: 'capitalize' }}>{r.source}</td>
                  <td className="r" style={{ color: 'var(--human)', fontWeight: 600 }}>{fmt(r.genuineClicks)}</td>
                  <td className="r">{fmt(r.replies)}</td>
                  <td className="r faint">{fmt(r.botClicks)}</td>
                  <td className="faint">{ago(r.lastActivityAt)}</td>
                </tr>
              );
            })}</tbody>
          </table></div>
        ) : (
          <Empty icon="target" title={status === 'new' ? 'No new leads' : 'No leads here'}
            body={status === 'new' ? 'When someone genuinely clicks, replies or fills in your website form, they appear here with an owner.' : 'Try another tab or clear the search.'} />
        )}
        <Pager prev={prev} next={next} href={pageAt} first={sp.cursor && !prev ? qs({}) : null} />
      </Card>
    </div>
  );
}
