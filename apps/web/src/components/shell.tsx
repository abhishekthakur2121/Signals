'use client';

import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import { logout } from '@/app/login/actions';
import { NAV } from './nav';
import { BizDot, BizMark, Icon, type IconName } from './ui';

export interface ShellBusiness { id: string; slug: string; name: string; color: string; allowed: boolean; archived?: boolean; initials?: string | null; logo?: string | null }
export interface ShellAlert { severity: 'info' | 'warning' | 'critical'; title: string; target: string; orgColor: string }

function useSection() {
  const path = usePathname();
  const seg = path.split('/');
  return { biz: seg[2] ?? 'all', section: seg[3] ?? 'overview' };
}

function usePop(): [boolean, (v: boolean) => void, React.RefObject<HTMLDivElement | null>] {
  const [o, setO] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const f = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) setO(false); };
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') setO(false); };
    document.addEventListener('mousedown', f);
    document.addEventListener('keydown', k);
    return () => { document.removeEventListener('mousedown', f); document.removeEventListener('keydown', k); };
  }, []);
  return [o, setO, ref];
}

function Brand({ compact }: { compact?: boolean }) {
  return (
    <>
      <div className="logo"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" aria-hidden="true"><path d="M2 12h4l3-7 6 14 3-7h4" /></svg></div>
      {!compact && <div style={{ lineHeight: 1.15, minWidth: 0 }}><div style={{ fontWeight: 600 }}>Signal</div><div className="faint" style={{ fontSize: 11 }}>Gempro / AiVACO group</div></div>}
    </>
  );
}

/** The section list, shared by the desktop sidebar and the phone drawer. */
function NavList({ collapsed = false, alertCount, onNavigate }: { collapsed?: boolean; alertCount: number; onNavigate?: () => void }) {
  const { biz, section } = useSection();
  const [soonOpen, setSoonOpen] = useState(false);
  const built = NAV.filter((n) => n.built);
  const soon = NAV.filter((n) => !n.built);
  const showSoon = soonOpen || soon.some((n) => n.key === section);
  const item = (n: (typeof NAV)[number]) => (
    <Link key={n.key} href={`/b/${biz}/${n.key}`} onClick={onNavigate} className={`nav-i${section === n.key ? ' on' : ''}${n.built ? '' : ' soon'}`} title={collapsed ? n.label : undefined} aria-current={section === n.key ? 'page' : undefined}>
      <Icon n={n.icon} />{!collapsed && <span>{n.label}</span>}
      {n.key === 'deliverability' && alertCount > 0 && (collapsed
        ? <span className="nav-dot" aria-label={`${alertCount} alerts`} />
        : <span className="nav-count num" aria-label={`${alertCount} alerts`}>{alertCount}</span>)}
    </Link>
  );
  return (
    <nav aria-label="Main">
      {built.map(item)}
      {soon.length > 0 && <>
        <div className="nav-sep" />
        <button type="button" className="nav-i nav-group" onClick={() => setSoonOpen(!soonOpen)} aria-expanded={showSoon} title={collapsed ? 'Coming soon' : undefined}>
          <Icon n={showSoon ? 'chev' : 'chevR'} s={14} />{!collapsed && <span>Coming soon</span>}
          {!collapsed && <span className="faint num" style={{ marginLeft: 'auto', fontSize: 11 }}>{soon.length}</span>}
        </button>
        {showSoon && soon.map(item)}
      </>}
    </nav>
  );
}

const SIDE_KEY = 'sig.side';

export function Sidebar({ alertCount }: { alertCount: number }) {
  const [collapsed, setCollapsed] = useState(false);
  // Remember the choice between visits (read after mount, so server and client render the same).
  useEffect(() => { try { setCollapsed(localStorage.getItem(SIDE_KEY) === 'collapsed'); } catch { /* storage unavailable */ } }, []);
  const toggle = () => {
    const next = !collapsed;
    setCollapsed(next);
    try { localStorage.setItem(SIDE_KEY, next ? 'collapsed' : 'open'); } catch { /* storage unavailable */ }
  };
  return (
    <aside className={`side${collapsed ? ' collapsed' : ''}`}>
      <div className="side-head"><Brand compact={collapsed} /></div>
      <NavList collapsed={collapsed} alertCount={alertCount} />
      <div className="side-foot">
        <button type="button" className="nav-i" onClick={toggle} aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'} title={collapsed ? 'Expand sidebar' : undefined}>
          <Icon n="panel" />{!collapsed && <span>Collapse</span>}
        </button>
      </div>
    </aside>
  );
}

/** Phones and narrow windows: the sidebar is hidden, so the menu button opens it as a drawer. */
function MobileNav({ alertCount }: { alertCount: number }) {
  const [open, setOpen] = useState(false);
  const path = usePathname();
  const closeBtn = useRef<HTMLButtonElement>(null);
  useEffect(() => { setOpen(false); }, [path]);
  useEffect(() => {
    if (!open) return;
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('keydown', k);
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    closeBtn.current?.focus();
    return () => { document.removeEventListener('keydown', k); document.body.style.overflow = prev; };
  }, [open]);
  return (
    <>
      <button type="button" className="btn icon ghost show-sm" onClick={() => setOpen(true)} aria-label="Open menu" aria-expanded={open}>
        <Icon n="menu" />
        {alertCount > 0 && <span className="nav-dot on-btn" />}
      </button>
      {open && (
        <div className="mnav-scrim" onMouseDown={() => setOpen(false)}>
          <aside className="mnav" role="dialog" aria-modal="true" aria-label="Menu" onMouseDown={(e) => e.stopPropagation()}>
            <div className="side-head">
              <Brand />
              <button ref={closeBtn} type="button" className="btn icon ghost" style={{ marginLeft: 'auto' }} onClick={() => setOpen(false)} aria-label="Close menu"><Icon n="x" /></button>
            </div>
            <NavList alertCount={alertCount} onNavigate={() => setOpen(false)} />
          </aside>
        </div>
      )}
    </>
  );
}

function BizSwitcher({ businesses, canGroup }: { businesses: ShellBusiness[]; canGroup: boolean }) {
  const { biz, section } = useSection();
  const [o, setO, ref] = usePop();
  const cur = businesses.find((b) => b.slug === biz);
  const target = section === 'campaigns' || section === 'overview' || section === 'businesses' ? section : 'overview';
  // Archived businesses drop out of the switcher (group admins still reach them from Businesses).
  const listed = businesses.filter((b) => !b.archived);
  const grid = <span style={{ display: 'inline-grid', gridTemplateColumns: 'repeat(3,4px)', gap: 1 }}>{listed.map((b) => <span key={b.id} style={{ width: 4, height: 4, borderRadius: 1, background: b.color }} />)}</span>;
  return (
    <div ref={ref} style={{ position: 'relative' }}>
      <button type="button" className="btn biz-switch" onClick={() => setO(!o)} aria-haspopup="menu" aria-expanded={o}>
        {cur ? <BizMark b={cur} s={18} /> : grid}
        <span className="ell">{cur ? cur.name : 'All businesses (Group)'}</span>
        <Icon n="chev" s={14} style={{ marginLeft: 'auto', opacity: 0.6 }} />
      </button>
      {o && (
        <div className="menu" role="menu">
          {canGroup && <>
            <Link role="menuitem" className="menu-i" href={`/b/all/${target}`} onClick={() => setO(false)}>{grid}<span>All businesses (Group)</span>{biz === 'all' && <Icon n="check" s={14} style={{ marginLeft: 'auto' }} />}</Link>
            <div className="nav-sep" />
          </>}
          <div className="menu-lbl">Businesses</div>
          {listed.map((b) => (
            <Link role="menuitem" key={b.id} className={`menu-i${b.allowed ? '' : ' dis'}`} href={`/b/${b.slug}/${target}`} onClick={() => setO(false)}>
              <BizMark b={b} s={18} /><span>{b.name}</span>
              {!b.allowed && <Icon n="lock" s={12} style={{ marginLeft: 'auto' }} />}
              {biz === b.slug && <Icon n="check" s={14} style={{ marginLeft: 'auto' }} />}
            </Link>
          ))}
        </div>
      )}
    </div>
  );
}

function Bell({ alerts }: { alerts: ShellAlert[] }) {
  const { biz } = useSection();
  const [o, setO, ref] = usePop();
  return (
    <div ref={ref} style={{ position: 'relative' }}>
      <button type="button" className="btn icon ghost" onClick={() => setO(!o)} style={{ position: 'relative' }} aria-label={`Deliverability alerts (${alerts.length})`}>
        <Icon n="bell" />
        {alerts.length > 0 && <span style={{ position: 'absolute', top: 5, right: 6, width: 7, height: 7, borderRadius: 4, background: 'var(--crit)', boxShadow: '0 0 0 2px var(--panel)' }} />}
      </button>
      {o && (
        <div className="menu" style={{ left: 'auto', right: 0, width: 'min(360px, calc(100vw - 24px))', padding: 0 }}>
          <div style={{ padding: '10px 12px', borderBottom: '1px solid var(--line)', display: 'flex' }}><b>Deliverability alerts</b><span className="faint" style={{ marginLeft: 'auto' }}>{alerts.length} active</span></div>
          {alerts.length === 0 && <div className="faint" style={{ padding: 12 }}>No active alerts.</div>}
          {alerts.slice(0, 4).map((a, i) => (
            <div key={i} className="alert" style={{ padding: '10px 12px' }}>
              <div className={`sev ${a.severity}`}><Icon n={a.severity === 'critical' ? 'octa' : a.severity === 'warning' ? 'alert' : 'info'} s={13} /></div>
              <div><div style={{ fontWeight: 500 }}>{a.title}</div><div className="faint" style={{ fontSize: 11.5, display: 'flex', gap: 6, alignItems: 'center' }}><BizDot color={a.orgColor} s={6} />{a.target}</div></div>
            </div>
          ))}
          <div style={{ padding: 8, borderTop: '1px solid var(--line)' }}>
            <Link className="btn ghost" style={{ width: '100%', justifyContent: 'center' }} href={`/b/${biz}/deliverability`} onClick={() => setO(false)}>Open deliverability</Link>
          </div>
        </div>
      )}
    </div>
  );
}

function ThemeToggle() {
  const [dark, setDark] = useState(false);
  useEffect(() => setDark(document.documentElement.dataset.theme === 'dark'), []);
  const flip = () => {
    const next = dark ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    try { localStorage.setItem('sig.theme', next); } catch { /* storage unavailable */ }
    setDark(!dark);
  };
  return <button type="button" className="btn icon ghost" onClick={flip} aria-label="Toggle theme"><Icon n={dark ? 'sun' : 'moon'} /></button>;
}

function UserMenu({ name, email, roleLabel }: { name: string; email: string; roleLabel: string }) {
  const [o, setO, ref] = usePop();
  const initials = name.split(/\s+/).map((p) => p[0]).join('').slice(0, 2).toUpperCase();
  return (
    <div ref={ref} style={{ position: 'relative' }}>
      <button type="button" className="btn ghost" style={{ padding: '0 4px 0 2px' }} onClick={() => setO(!o)} aria-label="Account menu" aria-expanded={o}>
        <span style={{ width: 24, height: 24, borderRadius: 12, background: 'var(--accent-soft)', color: 'var(--accent)', display: 'grid', placeItems: 'center', fontSize: 11, fontWeight: 600 }}>{initials}</span>
        <Icon n="chev" s={14} style={{ opacity: 0.6 }} />
      </button>
      {o && (
        <div className="menu" style={{ left: 'auto', right: 0 }}>
          <div style={{ padding: '6px 8px 8px' }}><div style={{ fontWeight: 600 }}>{name}</div><div className="faint" style={{ fontSize: 11.5 }}>{email}</div><div className="tag" style={{ marginTop: 6 }}>{roleLabel}</div></div>
          <div className="nav-sep" />
          <Link className="menu-i" href="/account/security" onClick={() => setO(false)}><Icon n="shield" s={14} />Two-factor login</Link>
          <form action={logout}><button type="submit" className="menu-i"><Icon n="logout" s={14} />Sign out</button></form>
        </div>
      )}
    </div>
  );
}

export function Topbar(p: { businesses: ShellBusiness[]; canGroup: boolean; alerts: ShellAlert[]; user: { name: string; email: string; roleLabel: string }; context: { name: string; color: string } | null; rangeLabel: string; campaigns: SearchCampaign[] }) {
  return (
    <header className="top">
      <MobileNav alertCount={p.alerts.filter((a) => a.severity !== 'info').length} />
      <BizSwitcher businesses={p.businesses} canGroup={p.canGroup} />
      <QuickSearch businesses={p.businesses.filter((b) => b.allowed && !b.archived)} campaigns={p.campaigns} canGroup={p.canGroup} />
      <div className="top-r">
        <div className="ctx hide-sm" title="All actions on this screen apply to this context">
          {p.context ? <><BizDot color={p.context.color} />Acting as <b style={{ fontWeight: 600 }}>{p.context.name}</b></>
            : <><Icon n="eye" s={13} />Group view<span className="hide-md">&nbsp;· read-only, consolidated</span></>}
        </div>
        <span className="btn hide-md" aria-label="Date range"><Icon n="cal" s={14} />{p.rangeLabel}</span>
        <Bell alerts={p.alerts} />
        <ThemeToggle />
        <UserMenu {...p.user} />
      </div>
    </header>
  );
}

export interface SearchCampaign { id: string; name: string; biz: string; color: string }
interface Hit { href: string; label: string; hint: string; color?: string; icon: IconName }

/** Ctrl/Cmd+K (or /) quick jump to pages, businesses and campaigns. Filters data already in scope. */
function QuickSearch({ businesses, campaigns, canGroup }: { businesses: ShellBusiness[]; campaigns: SearchCampaign[]; canGroup: boolean }) {
  const { biz } = useSection();
  const router = useRouter();
  const [o, setO] = useState(false);
  const [q, setQ] = useState('');
  const [sel, setSel] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      const typing = e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); setO(true); }
      else if (e.key === '/' && !typing) { e.preventDefault(); setO(true); }
    };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, []);
  useEffect(() => {
    if (!o) return;
    setQ('');
    setSel(0);
    const t = setTimeout(() => input.current?.focus(), 0);
    return () => clearTimeout(t);
  }, [o]);

  const all: Hit[] = [
    ...NAV.map((n) => ({ href: `/b/${biz}/${n.key}`, label: n.label, hint: n.built ? n.hint : `Coming soon · ${n.hint}`, icon: n.icon })),
    ...(canGroup ? [{ href: '/b/all/overview', label: 'All businesses (Group)', hint: 'Consolidated group view', icon: 'biz' as const }] : []),
    ...businesses.map((b) => ({ href: `/b/${b.slug}/overview`, label: b.name, hint: 'Business dashboard', color: b.color, icon: 'biz' as const })),
    ...campaigns.map((c) => ({ href: `/b/${c.biz}/campaigns/${c.id}`, label: c.name, hint: 'Campaign report', color: c.color, icon: 'campaign' as const })),
  ];
  const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
  const hits = (terms.length ? all.filter((h) => terms.every((t) => `${h.label} ${h.hint}`.toLowerCase().includes(t))) : all).slice(0, 12);
  const go = (h: Hit | undefined) => { if (!h) return; setO(false); router.push(h.href); };

  return (
    <>
      <button type="button" className="search" onClick={() => setO(true)} aria-label="Search pages, businesses and campaigns">
        <Icon n="search" s={14} /><span>Search pages, businesses, campaigns</span><kbd className="kbd hide-sm">Ctrl K</kbd>
      </button>
      {o && (
        <div className="palette-scrim" onMouseDown={() => setO(false)}>
          <div className="palette" role="dialog" aria-modal="true" aria-label="Quick search" onMouseDown={(e) => e.stopPropagation()}>
            <div className="palette-in"><Icon n="search" s={15} />
              <input ref={input} value={q} placeholder="Type to search…" aria-label="Search"
                onChange={(e) => { setQ(e.target.value); setSel(0); }}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') setO(false);
                  if (e.key === 'ArrowDown') { e.preventDefault(); setSel((x) => Math.min(x + 1, hits.length - 1)); }
                  if (e.key === 'ArrowUp') { e.preventDefault(); setSel((x) => Math.max(x - 1, 0)); }
                  if (e.key === 'Enter') go(hits[sel]);
                }} />
            </div>
            <div className="palette-list" role="listbox">
              {hits.length === 0 && <div className="faint" style={{ padding: 14 }}>No matches.</div>}
              {hits.map((h, i) => (
                <button type="button" key={h.href + h.label} role="option" aria-selected={i === sel} className={`palette-i${i === sel ? ' on' : ''}`}
                  onMouseEnter={() => setSel(i)} onClick={() => go(h)}>
                  {h.color ? <BizDot color={h.color} /> : <Icon n={h.icon} s={14} />}
                  <span style={{ fontWeight: 500 }}>{h.label}</span><span className="faint" style={{ fontSize: 11.5, marginLeft: 'auto' }}>{h.hint}</span>
                </button>
              ))}
            </div>
            <div className="palette-foot faint"><span>↑↓ move</span><span>Enter open</span><span>Esc close</span></div>
          </div>
        </div>
      )}
    </>
  );
}
