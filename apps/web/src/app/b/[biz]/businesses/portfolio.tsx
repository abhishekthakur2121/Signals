'use client';

import Link from 'next/link';
import { useEffect, useMemo, useState } from 'react';
import { BizMark, fmt, Icon, pct, Spark } from '@/components/ui';
import type { Health } from '@/lib/business-health';
import type { PortfolioRow } from '@/lib/businesses';
import { DnsPill, HealthPill, Progress } from './parts';

type SortKey = 'name' | 'health' | 'contacts' | 'sent' | 'rate' | 'leads' | 'newest';
const SORTS: { key: SortKey; label: string }[] = [
  { key: 'health', label: 'Needs attention first' },
  { key: 'name', label: 'Name (A–Z)' },
  { key: 'contacts', label: 'Most contacts' },
  { key: 'sent', label: 'Most emails sent' },
  { key: 'rate', label: 'Best genuine click rate' },
  { key: 'leads', label: 'Most open leads' },
  { key: 'newest', label: 'Newest first' },
];
const HEALTH_ORDER: Record<Health, number> = { critical: 0, attention: 1, setup: 2, healthy: 3, archived: 4 };
type Filter = 'all' | 'attention' | 'setup' | 'archived';
const rate = (r: PortfolioRow) => (r.delivered ? r.genuineClickers / r.delivered : 0);
const VIEW_KEY = 'sig.biz.view';

export function Portfolio({ rows, current, compact = false }: { rows: PortfolioRow[]; current?: string; compact?: boolean }) {
  const [q, setQ] = useState('');
  const [sort, setSort] = useState<SortKey>('health');
  const [filter, setFilter] = useState<Filter>('all');
  const [view, setView] = useState<'cards' | 'table'>('cards');
  useEffect(() => { try { if (localStorage.getItem(VIEW_KEY) === 'table') setView('table'); } catch { /* storage unavailable */ } }, []);
  const pickView = (v: 'cards' | 'table') => { setView(v); try { localStorage.setItem(VIEW_KEY, v); } catch { /* storage unavailable */ } };

  const counts = {
    all: rows.filter((r) => !r.archived).length,
    attention: rows.filter((r) => r.verdict.health === 'critical' || r.verdict.health === 'attention').length,
    setup: rows.filter((r) => r.verdict.health === 'setup').length,
    archived: rows.filter((r) => r.archived).length,
  };
  const shown = useMemo(() => {
    const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
    const list = rows.filter((r) => {
      if (filter === 'all' && r.archived) return false;
      if (filter === 'attention' && !(r.verdict.health === 'critical' || r.verdict.health === 'attention')) return false;
      if (filter === 'setup' && r.verdict.health !== 'setup') return false;
      if (filter === 'archived' && !r.archived) return false;
      const hay = `${r.name} ${r.slug} ${r.industry ?? ''} ${r.city ?? ''} ${r.website ?? ''}`.toLowerCase();
      return terms.every((t) => hay.includes(t));
    });
    const by: Record<SortKey, (a: PortfolioRow, b: PortfolioRow) => number> = {
      name: (a, b) => a.name.localeCompare(b.name),
      health: (a, b) => HEALTH_ORDER[a.verdict.health] - HEALTH_ORDER[b.verdict.health] || a.name.localeCompare(b.name),
      contacts: (a, b) => b.contacts - a.contacts,
      sent: (a, b) => b.sent - a.sent,
      rate: (a, b) => rate(b) - rate(a),
      leads: (a, b) => b.openLeads - a.openLeads,
      newest: (a, b) => b.createdAt.localeCompare(a.createdAt),
    };
    return [...list].sort(by[sort]);
  }, [rows, q, sort, filter]);

  return (
    <div className="stack" style={{ gap: 12 }}>
      <div className="biz-toolbar">
        <div className="filters" role="tablist" aria-label="Filter businesses">
          {([['all', 'Active'], ['attention', 'Needs attention'], ['setup', 'Setting up'], ...(counts.archived ? [['archived', 'Archived']] : [])] as [Filter, string][]).map(([k, label]) => (
            <button key={k} type="button" role="tab" aria-selected={filter === k} className={`chip${filter === k ? ' on' : ''}`} onClick={() => setFilter(k)}>
              {label}<span className="n">{counts[k]}</span>
            </button>
          ))}
        </div>
        <div className="biz-tools">
          <label className="biz-search">
            <Icon n="search" s={14} />
            <input className="input" type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search name, industry, city" aria-label="Search businesses" />
          </label>
          <select className="input" value={sort} onChange={(e) => setSort(e.target.value as SortKey)} aria-label="Sort businesses">
            {SORTS.map((s) => <option key={s.key} value={s.key}>{s.label}</option>)}
          </select>
          {!compact && (
            <div className="seg" role="group" aria-label="View">
              <button type="button" className={view === 'cards' ? 'on' : ''} aria-pressed={view === 'cards'} onClick={() => pickView('cards')}>Cards</button>
              <button type="button" className={view === 'table' ? 'on' : ''} aria-pressed={view === 'table'} onClick={() => pickView('table')}>Table</button>
            </div>
          )}
        </div>
      </div>

      {shown.length === 0 && <div className="card"><div className="empty"><h4>No businesses match</h4><p>Try another search or filter.</p></div></div>}

      {shown.length > 0 && (view === 'cards' || compact) && (
        <div className="biz-grid">
          {shown.map((r) => <BizCard key={r.id} r={r} current={r.slug === current} />)}
        </div>
      )}

      {shown.length > 0 && view === 'table' && !compact && (
        <div className="card scroll-x">
          <table className="t biz-table">
            <thead><tr>
              <th>Business</th><th>Health</th><th className="r">Contacts</th><th className="r">Sent · 30 d</th><th className="r">Genuine click rate</th>
              <th className="r">Replies</th><th className="r">Open leads</th><th>Mailboxes</th><th>DNS</th><th>Auto-pause</th><th>Onboarding</th>
            </tr></thead>
            <tbody>
              {shown.map((r) => (
                <tr key={r.id} className="row-link" style={r.archived ? { opacity: 0.65 } : undefined}>
                  <td><div style={{ display: 'flex', gap: 8, alignItems: 'center' }}><BizMark b={r} s={22} />
                    <div><Link className="stretch" href={`/b/${r.slug}/businesses`} style={{ color: 'var(--text)', fontWeight: 600 }}>{r.name}</Link>
                      <div className="faint" style={{ fontSize: 11 }}>{r.industry ?? r.slug}</div></div></div></td>
                  <td><HealthPill health={r.verdict.health} title={r.verdict.reasons.join(' · ')} /></td>
                  <td className="r">{fmt(r.contacts)}</td>
                  <td className="r">{fmt(r.sent)}</td>
                  <td className="r" style={{ color: 'var(--human)', fontWeight: 600 }}>{pct(r.genuineClickers, r.delivered)}</td>
                  <td className="r">{fmt(r.replies)}</td>
                  <td className="r">{fmt(r.openLeads)}{r.hotLeads > 0 && <span className="faint"> · {r.hotLeads} hot</span>}</td>
                  <td>{r.mailboxesActive}/{r.mailboxesTotal}{r.warmingUp > 0 && <span className="faint"> · {r.warmingUp} warming</span>}</td>
                  <td><DnsPill dns={r.dns} /></td>
                  <td>{r.autoPaused > 0 ? <span className="pill fail">{r.autoPaused} paused</span> : r.autoPause ? <span className="pill ok">On</span> : <span className="pill warn">Off</span>}</td>
                  <td style={{ minWidth: 120 }}>{r.onboarding.completedAt ? <span className="faint">Complete</span> : <Progress done={r.onboarding.done} total={r.onboarding.total} />}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function BizCard({ r, current }: { r: PortfolioRow; current: boolean }) {
  const pctNum = r.delivered ? (r.genuineClickers / r.delivered) * 100 : null;
  return (
    <article className={`biz-card${r.archived ? ' archived' : ''}${current ? ' current' : ''}`} style={{ ['--biz' as string]: r.color }}>
      <div className="biz-card-h">
        <BizMark b={r} s={38} />
        <div style={{ minWidth: 0, flex: 1 }}>
          <h3 className="ell"><Link href={`/b/${r.slug}/businesses`}>{r.name}</Link></h3>
          <div className="faint ell" style={{ fontSize: 11.5 }}>{[r.industry, r.city].filter(Boolean).join(' · ') || `/b/${r.slug}`}</div>
        </div>
        <HealthPill health={r.verdict.health} title={r.verdict.reasons.join(' · ')} />
      </div>
      <div className="biz-why faint">{r.verdict.reasons[0]}</div>
      <div className="biz-stats">
        <div className="biz-stat"><b>{fmt(r.contacts)}</b><span>Contacts</span></div>
        <div className="biz-stat"><b>{fmt(r.sent)}</b><span>Sent · 30 d</span></div>
        <div className="biz-stat"><b style={{ color: pctNum != null ? 'var(--human)' : undefined }}>{pctNum == null ? '—' : `${pctNum.toFixed(1)}%`}</b><span>Genuine clicks</span></div>
        <div className="biz-stat"><b>{fmt(r.replies)}</b><span>Replies</span></div>
        <div className="biz-stat"><b>{fmt(r.openLeads)}</b><span>{r.hotLeads ? `Open leads · ${r.hotLeads} hot` : 'Open leads'}</span></div>
        <div className="biz-stat"><b>{r.mailboxesActive}<span className="faint" style={{ fontSize: 12, fontWeight: 500 }}>/{r.mailboxesTotal}</span></b><span>{r.warmingUp ? `Mailboxes · ${r.warmingUp} warming` : 'Mailboxes'}</span></div>
      </div>
      <div className="biz-card-f">
        <DnsPill dns={r.dns} />
        {r.autoPaused > 0 ? <span className="pill fail"><Icon n="octa" s={11} />{r.autoPaused} auto-paused</span>
          : <span className={`pill ${r.autoPause ? 'ok' : 'warn'}`}><Icon n="shield" s={11} />Auto-pause {r.autoPause ? 'on' : 'off'}</span>}
        {(r.alertsCritical + r.alertsWarning) > 0 && <span className="pill warn"><Icon n="alert" s={11} />{r.alertsCritical + r.alertsWarning} alerts</span>}
        <span style={{ marginLeft: 'auto' }}><Spark data={r.spark} color={r.color} w={72} h={20} /></span>
      </div>
      {!r.archived && !r.onboarding.completedAt && (
        <div style={{ padding: '0 14px 10px' }}>
          <div className="faint" style={{ fontSize: 11, marginBottom: 4 }}>Onboarding</div>
          <Progress done={r.onboarding.done} total={r.onboarding.total} />
        </div>
      )}
      <div className="biz-links">
        {r.archived ? (
          <>
            <Link className="btn ghost" href={`/b/${r.slug}/businesses`}><Icon n="biz" s={13} />Record</Link>
            <Link className="btn ghost" href={`/b/${r.slug}/businesses/settings?tab=danger`}><Icon n="history" s={13} />Unarchive</Link>
          </>
        ) : (
          <>
            <Link className="btn ghost" href={`/b/${r.slug}/overview`}><Icon n="overview" s={13} />Overview</Link>
            <Link className="btn ghost" href={`/b/${r.slug}/campaigns`}><Icon n="campaign" s={13} />Campaigns</Link>
            <Link className="btn ghost" href={`/b/${r.slug}/leads`}><Icon n="target" s={13} />Leads</Link>
            <Link className="btn ghost" href={`/b/${r.slug}/businesses/settings`}><Icon n="settings" s={13} />Profile</Link>
          </>
        )}
      </div>
    </article>
  );
}
