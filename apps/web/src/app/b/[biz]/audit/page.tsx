import Link from 'next/link';
import { BizDot, Card, Empty, Icon } from '@/components/ui';
import { auditActions, canExportAudit, canReadAudit, parseAuditFilters, searchAudit } from '@/lib/audit-query';
import { FORBIDDEN, fmtWhen } from '@/lib/org';
import { loadDataScope } from '@/lib/scope';

const PAGE = 50;
type SP = Record<'actor' | 'action' | 'from' | 'to' | 'q' | 'before', string | undefined>;

function summary(m: Record<string, unknown>): string {
  return Object.entries(m).slice(0, 6).map(([k, v]) => `${k}: ${typeof v === 'object' ? JSON.stringify(v) : String(v)}`).join(' · ').slice(0, 240);
}

export default async function AuditPage({ params, searchParams }: { params: Promise<{ biz: string }>; searchParams: Promise<SP> }) {
  const { biz } = await params;
  const sp = await searchParams;
  const s = await loadDataScope(biz);
  if (!s) return null;
  const scope = s.scope;
  const title = scope.kind === 'org' ? scope.org.name : 'All businesses';
  const head = (
    <div className="ph"><div>
      <div className="crumb">{scope.kind === 'org' && <BizDot color={scope.org.color} />}{title}<Icon n="chevR" s={12} />Audit log</div>
      <h1>Audit log</h1>
    </div></div>
  );
  if (!canReadAudit(s.actor, scope)) {
    return <div className="page">{head}<div className="card"><Empty icon="lock" title="Owner or Admin role needed" body={`${FORBIDDEN} Group-wide audit logs are for group admins.`} /></div></div>;
  }
  const f = parseAuditFilters(sp);
  const group = scope.kind === 'group';
  const [{ rows, next }, actions] = await Promise.all([searchAudit(s.ctx, group, f, PAGE), auditActions(s.ctx, group)]);
  const names = new Map(s.actor.directory.map((b) => [b.id, b]));
  const qs = (patch: Partial<SP>) => {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries({ actor: f.actor, action: f.action, from: f.from, to: f.to, q: f.q, ...patch })) if (v) p.set(k, String(v));
    return p.toString();
  };
  const filtered = !!(f.actor || f.action || f.from || f.to || f.q);

  return (
    <div className="page">
      {head}
      <Card title="Filter" sub={`Read-only. Entries cannot be changed or deleted.${group ? ' The group view includes sign-ins and other account events.' : ''}`}>
        <form method="get" className="form-grid">
          <label className="field"><span>Person</span><input className="input" name="actor" defaultValue={f.actor ?? ''} placeholder="Name or email" maxLength={200} /></label>
          <label className="field"><span>Action</span><input className="input" name="action" defaultValue={f.action ?? ''} placeholder="e.g. user. or contact.import" list="audit-actions" maxLength={100} />
            <datalist id="audit-actions">{actions.map((a) => <option key={a} value={a} />)}</datalist></label>
          <label className="field"><span>From</span><input className="input" name="from" type="date" defaultValue={f.from ?? ''} /></label>
          <label className="field"><span>To</span><input className="input" name="to" type="date" defaultValue={f.to ?? ''} /></label>
          <label className="field"><span>Text</span><input className="input" name="q" defaultValue={f.q ?? ''} placeholder="Any detail, id or IP address" maxLength={200} /></label>
          <div className="field" style={{ justifyContent: 'flex-end', flexDirection: 'row', gap: 8, alignItems: 'flex-end' }}>
            <button className="btn primary" type="submit"><Icon n="search" s={14} />Search</button>
            {filtered && <Link className="btn" href={`/b/${biz}/audit`}>Clear</Link>}
          </div>
        </form>
      </Card>

      <Card pad={false} title={f.before ? 'Older entries' : 'Newest first'}
        right={canExportAudit(s.actor, scope)
          ? <a className="btn" href={`/api/audit/export?biz=${encodeURIComponent(biz)}&${qs({})}`}><Icon n="download" s={14} />Export CSV</a>
          : undefined}>
        {rows.length ? (
          <div className="scroll-x"><table className="t">
            <thead><tr><th>When</th><th>Who</th>{group && <th>Business</th>}<th>Action</th><th>Details</th><th>IP</th></tr></thead>
            <tbody>{rows.map((r) => {
              const b = r.orgId ? names.get(r.orgId) : null;
              return (
                <tr key={r.id}>
                  <td className="faint" style={{ whiteSpace: 'nowrap' }}>{fmtWhen(r.at)}</td>
                  <td>{r.actorName ?? <span className="faint">{r.metadata.via === 'api' ? 'API key' : 'System'}</span>}
                    {r.actorEmail && <div className="faint" style={{ fontSize: 11.5 }}>{r.actorEmail}</div>}</td>
                  {group && <td>{b ? <><BizDot color={b.color} /> {b.name}</> : <span className="faint">Group</span>}</td>}
                  <td><code>{r.action}</code>{r.entityType && <div className="faint" style={{ fontSize: 11.5 }}>{r.entityType}{r.entityId ? ` ${r.entityId.slice(0, 36)}` : ''}</div>}</td>
                  <td className="faint" style={{ fontSize: 11.5, maxWidth: 380, overflowWrap: 'anywhere' }}>{summary(r.metadata)}</td>
                  <td className="mono faint">{r.ip ?? ''}</td>
                </tr>
              );
            })}</tbody>
          </table></div>
        ) : <Empty icon="audit" title="No entries" body={filtered ? 'Nothing matches these filters.' : 'Nothing has been recorded yet.'} />}
        <div className="form-actions" style={{ padding: '0 16px 16px' }}>
          {f.before && <Link className="btn" href={`/b/${biz}/audit?${qs({})}`}>Newest</Link>}
          {next && <Link className="btn" href={`/b/${biz}/audit?${qs({ before: String(next) })}`}>Older<Icon n="chevR" s={14} /></Link>}
        </div>
      </Card>
    </div>
  );
}
