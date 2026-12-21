import Link from 'next/link';
import { countryName } from '@signal/db';
import { BizMark, Card, Empty, fmt, Icon, pct } from '@/components/ui';
import { canArchiveBusiness, canCreateBusiness, canEditBusiness } from '@/lib/auth/permissions';
import { roleName, worstDns } from '@/lib/business-health';
import { activityLabel, loadBusinessRecord, loadPortfolio } from '@/lib/businesses';
import { ago, fmtWhen } from '@/lib/org';
import { loadDataScope } from '@/lib/scope';
import { markWorkflowsReviewedAction } from './actions';
import { DnsPill, HealthPill, OnboardingChecklist, Stat } from './parts';
import { Portfolio } from './portfolio';

export const metadata = { title: 'Businesses · Signal' };

export default async function BusinessesHome({ params, searchParams }: {
  params: Promise<{ biz: string }>; searchParams: Promise<{ created?: string; error?: string }>;
}) {
  const { biz } = await params;
  const sp = await searchParams;
  const s = await loadDataScope(biz);
  if (!s) return null;
  const { actor, scope } = s;
  const rows = await loadPortfolio(actor);
  const canCreate = canCreateBusiness(actor);
  const newBtn = canCreate && (
    <Link className="btn primary" href={`/b/${biz}/businesses/new`}><Icon n="plus" s={14} />New business</Link>
  );

  // ───────── group view: the portfolio ─────────
  if (scope.kind === 'group') {
    const active = rows.filter((r) => !r.archived);
    const sum = (k: 'contacts' | 'sent' | 'delivered' | 'genuineClickers' | 'replies' | 'openLeads') => active.reduce((n, r) => n + r[k], 0);
    const attention = active.filter((r) => r.verdict.health === 'critical' || r.verdict.health === 'attention').length;
    const setup = active.filter((r) => r.verdict.health === 'setup').length;
    return (
      <div className="page">
        <div className="ph">
          <div><div className="crumb">All businesses</div><h1>Businesses</h1></div>
          <div style={{ marginLeft: 'auto', display: 'flex', gap: 8 }}>{newBtn}</div>
        </div>
        {sp.error === 'forbidden' && <div className="banner warn" role="alert"><Icon n="alert" s={14} /><span>Your role does not allow that.</span></div>}
        <div className="kpis kpis-hero">
          <Stat label="Businesses" value={fmt(active.length)} sub={rows.length > active.length ? `${rows.length - active.length} archived` : 'All active'} />
          <Stat label="Contacts" value={fmt(sum('contacts'))} sub="Across the group" />
          <Stat label="Emails sent · 30 days" value={fmt(sum('sent'))} sub={`${fmt(sum('replies'))} replies`} />
          <Stat label="Genuine click rate · 30 days" value={pct(sum('genuineClickers'), sum('delivered'))} tone="good" sub="People only: bots and scanners never count" />
          <Stat label="Open leads" value={fmt(sum('openLeads'))} sub="New, contacted or qualified" />
          <Stat label="Need attention" value={fmt(attention)} tone={attention ? 'bad' : undefined} sub={setup ? `${setup} still setting up` : 'Everything else is healthy'} />
        </div>
        {rows.length === 0
          ? <div className="card"><Empty icon="biz" title="No businesses yet" body="Create the first business to start sending." action={newBtn || undefined} /></div>
          : <Portfolio rows={rows} />}
      </div>
    );
  }

  // ───────── one business: its company record ─────────
  const org = scope.org;
  const rec = await loadBusinessRecord(s.ctx, org.id, actor.groupId);
  if (!rec) return null;
  const me = rows.find((r) => r.id === org.id);
  const editable = canEditBusiness(actor, org.id);
  const p = rec.profile;
  const address = [p.addressLine1, p.addressLine2, p.city, p.region, p.postalCode, countryName(p.country)].filter(Boolean).join(', ');
  const others = rows.filter((r) => r.id !== org.id);
  const showChecklist = me && !rec.archivedAt && !me.onboarding.completedAt;
  const hidden = <input type="hidden" name="biz" value={biz} />;

  return (
    <div className="page">
      {sp.created && (
        <div className="banner ok" role="status"><Icon n="check" s={14} />
          <span><b>{rec.name} is ready.</b> Its settings, the prebuilt workflows and a website enquiry form were created. Work through the checklist below to start sending.</span>
        </div>
      )}
      {sp.error === 'forbidden' && <div className="banner warn" role="alert"><Icon n="alert" s={14} /><span>Your role does not allow that. Business owners and admins can change it.</span></div>}
      {rec.archivedAt && (
        <div className="banner warn" role="status"><Icon n="lock" s={14} />
          <span><b>Archived {ago(rec.archivedAt)}{rec.archivedBy ? ` by ${rec.archivedBy}` : ''}.</b> Nothing is sent from this business and it is hidden from the business switcher. All data is kept.
            {canArchiveBusiness(actor, org.id) && <> <Link href={`/b/${biz}/businesses/settings?tab=danger`}>Unarchive</Link></>}</span>
        </div>
      )}

      <section className="record-h card" style={{ ['--biz' as string]: rec.color }}>
        <BizMark b={{ name: rec.name, color: rec.color, initials: p.initials, logo: rec.logo }} s={64} />
        <div className="record-id">
          <div className="crumb">Business record</div>
          <h1>{rec.name}</h1>
          <div className="record-meta">
            {p.industry && <span><Icon n="biz" s={13} />{p.industry}</span>}
            {(p.city || p.country) && <span><Icon n="domain" s={13} />{[p.city, countryName(p.country)].filter(Boolean).join(', ')}</span>}
            {p.website && <a href={p.website} target="_blank" rel="noopener noreferrer"><Icon n="eye" s={13} />{p.website.replace(/^https?:\/\//, '').replace(/\/$/, '')}</a>}
            <span className="mono faint">/b/{rec.slug}</span>
          </div>
        </div>
        <div className="record-act">
          {me && <HealthPill health={me.verdict.health} title={me.verdict.reasons.join(' · ')} />}
          {editable && <Link className="btn" href={`/b/${biz}/businesses/settings`}><Icon n="settings" s={14} />Edit profile</Link>}
          <Link className="btn" href={`/b/${biz}/overview`}><Icon n="overview" s={14} />Dashboard</Link>
        </div>
      </section>

      {showChecklist && me && (
        <OnboardingChecklist slug={biz} items={me.onboarding.items} done={me.onboarding.done} total={me.onboarding.total}
          extra={editable ? {
            workflows: <form action={markWorkflowsReviewedAction}>{hidden}<button className="btn ghost" type="submit"><Icon n="check" s={13} />Mark as reviewed</button></form>,
          } : undefined} />
      )}

      {me && (
        <div className="kpis">
          <Stat label="Contacts" value={fmt(me.contacts)} />
          <Stat label="Emails sent · 30 days" value={fmt(me.sent)} sub={`${pct(me.delivered, me.sent)} delivered`} />
          <Stat label="Genuine click rate" value={pct(me.genuineClickers, me.delivered)} tone="good" sub={`${fmt(me.genuineClickers)} people clicked`} />
          <Stat label="Replies · 30 days" value={fmt(me.replies)} />
          <Stat label="Open leads" value={fmt(me.openLeads)} sub={me.hotLeads ? `${me.hotLeads} hot` : 'None hot yet'} />
          <Stat label="Mailboxes" value={`${me.mailboxesActive}/${me.mailboxesTotal}`} sub={me.warmingUp ? `${me.warmingUp} warming up` : 'active / connected'} />
        </div>
      )}

      <div className="split">
        <div className="stack" style={{ gap: 12 }}>
          <Card title="About" right={editable && <Link className="btn ghost" href={`/b/${biz}/businesses/settings`}>Edit</Link>}>
            {p.description ? <p style={{ marginTop: 0, whiteSpace: 'pre-wrap' }}>{p.description}</p>
              : <p className="faint" style={{ marginTop: 0 }}>No description yet.{editable && <> <Link href={`/b/${biz}/businesses/settings`}>Add one</Link>.</>}</p>}
            <dl className="kv">
              <dt>Legal name</dt><dd>{p.legalName ?? <span className="faint">Not set</span>}{p.companyNumber && <span className="faint"> · No. {p.companyNumber}</span>}</dd>
              <dt>Postal address</dt><dd>{address || <span className="pill warn">Missing: needed in email footers</span>}</dd>
              <dt>Industry</dt><dd>{p.industry ?? '—'}</dd>
              <dt>Company size</dt><dd>{p.employeeRange ? `${p.employeeRange} employees` : '—'}</dd>
              <dt>Founded</dt><dd>{p.foundedYear ?? '—'}</dd>
              <dt>Phone</dt><dd>{p.phone ?? '—'}</dd>
              <dt>LinkedIn</dt><dd>{p.linkedinUrl ? <a href={p.linkedinUrl} target="_blank" rel="noopener noreferrer">{p.linkedinUrl.replace(/^https:\/\/(www\.)?/, '')}</a> : '—'}</dd>
              <dt>Time zone</dt><dd>{rec.timezone}</dd>
              <dt>Currency</dt><dd>{p.currency}</dd>
              <dt>Created</dt><dd>{fmtWhen(rec.createdAt)}{rec.createdBy && <span className="faint"> by {rec.createdBy}</span>}</dd>
            </dl>
          </Card>

          <Card title="Sending" sub="Mailboxes, domains and safety" right={<Link className="btn ghost" href={`/b/${biz}/deliverability`}>Deliverability</Link>} pad={false}>
            <div className="assoc">
              {rec.domains.length === 0 && <div className="assoc-i faint">No sending domain yet. <Link href={`/b/${biz}/domains`}>Add one</Link>.</div>}
              {rec.domains.map((d) => (
                <div key={d.id} className="assoc-i">
                  <Icon n="domain" s={14} /><span className="mono ell">{d.domain}</span>
                  <span style={{ marginLeft: 'auto' }}><DnsPill dns={worstDns(d.checkedAt ? [d.spf, d.dkim, d.dmarc, d.mx] : ['unknown'])} /></span>
                </div>
              ))}
              {rec.mailboxes.map((m) => (
                <div key={m.id} className="assoc-i">
                  <Icon n="inbox" s={14} />
                  <div style={{ minWidth: 0 }}><div className="ell">{m.address}</div><div className="faint" style={{ fontSize: 11 }}>{m.displayName} · {m.provider} · {m.limitToday}/{m.dailyLimit} a day{m.warming ? ' (warming up)' : ''}</div></div>
                  <span style={{ marginLeft: 'auto' }} className={`pill ${m.status === 'active' ? 'ok' : m.status === 'paused' ? 'warn' : 'fail'}`} title={m.pausedReason ?? undefined}>{roleName(m.status)}</span>
                </div>
              ))}
              <div className="assoc-i faint" style={{ fontSize: 12 }}>
                <Icon n="flow" s={14} />{rec.workflows.active} of {rec.workflows.total} workflows on · {rec.forms} website form{rec.forms === 1 ? '' : 's'} · auto-pause {rec.autoPause ? 'on' : 'off'}
                <Link style={{ marginLeft: 'auto' }} href={`/b/${biz}/workflows`}>Workflows</Link>
              </div>
            </div>
          </Card>
        </div>

        <div className="stack" style={{ gap: 12 }}>
          <Card title="Team" sub={`${rec.team.filter((t) => t.active).length} people · plus ${rec.groupUsers.length} group user${rec.groupUsers.length === 1 ? '' : 's'}`}
            right={<Link className="btn ghost" href={`/b/${biz}/settings`}>Manage</Link>} pad={false}>
            <div className="assoc">
              {rec.team.length === 0 && <div className="assoc-i faint">Nobody added yet. Group admins can manage it.</div>}
              {rec.team.slice(0, 8).map((t) => (
                <div key={t.userId} className="assoc-i" style={t.active ? undefined : { opacity: 0.55 }}>
                  <span className="avatar">{t.name.split(/\s+/).map((x) => x[0]).join('').slice(0, 2).toUpperCase()}</span>
                  <div style={{ minWidth: 0 }}><div className="ell" style={{ fontWeight: 500 }}>{t.name}</div><div className="faint ell" style={{ fontSize: 11 }}>{t.email}</div></div>
                  <span className="tag" style={{ marginLeft: 'auto' }}>{t.active ? roleName(t.role) : 'Deactivated'}</span>
                </div>
              ))}
              {rec.team.length > 8 && <div className="assoc-i faint"><Link href={`/b/${biz}/settings`}>and {rec.team.length - 8} more</Link></div>}
            </div>
          </Card>

          <Card title="Activity" sub="Recent changes, from the audit log" right={<Link className="btn ghost" href={`/b/${biz}/audit`}>Audit log</Link>}>
            {rec.activity.length === 0 ? <p className="faint" style={{ margin: 0 }}>Nothing recorded yet.</p> : (
              <ul className="timeline">
                {rec.activity.map((a) => (
                  <li key={a.id}>
                    <span className={`dot ${a.action.startsWith('business.') ? 'info' : 'good'}`} />
                    <div style={{ minWidth: 0 }}>{activityLabel(a.action)}{a.actor && <span className="faint"> · {a.actor}</span>}</div>
                    <span className="when" title={fmtWhen(a.at)}>{ago(a.at)}</span>
                  </li>
                ))}
              </ul>
            )}
          </Card>
        </div>
      </div>

      {others.length > 0 && (
        <section className="stack" style={{ gap: 10 }}>
          <div className="ph" style={{ alignItems: 'center' }}>
            <h2 className="sec-t" style={{ margin: 0 }}>Your other businesses</h2>
            <div style={{ marginLeft: 'auto' }}>{newBtn}</div>
          </div>
          <Portfolio rows={others} current={org.slug} compact />
        </section>
      )}
    </div>
  );
}
