import type { FilterOptions } from '@signal/db';
import Link from 'next/link';
import type { BusinessRef } from '@/lib/auth/actor';
import { hasFilters, reportQuery, TABS, type ReportParams, type TabKey } from '@/lib/report-params';
import { BizDot, Icon } from '../ui';
import { RangeBar } from './client';

/** Which filters each tab honours (the others are ignored, and the page says so). */
export const TAB_FILTERS: Record<TabKey, readonly ('orgId' | 'campaignId' | 'mailboxId' | 'tag' | 'ownerId')[]> = {
  performance: ['orgId', 'campaignId', 'mailboxId', 'tag', 'ownerId'],
  campaigns: ['orgId', 'campaignId', 'mailboxId', 'tag', 'ownerId'],
  funnel: ['orgId', 'campaignId', 'mailboxId', 'tag', 'ownerId'],
  leads: ['orgId', 'ownerId'],
  audience: ['orgId', 'campaignId', 'mailboxId', 'tag', 'ownerId'],
  sendtime: ['orgId', 'campaignId', 'mailboxId', 'tag', 'ownerId'],
  mailboxes: ['orgId', 'campaignId', 'mailboxId', 'tag', 'ownerId'],
  workflows: ['orgId'],
  businesses: [],
};

export function ReportsHeader({ biz, org, title, sub, actions }: { biz: string; org: BusinessRef | null; title: string; sub?: string; actions?: React.ReactNode }) {
  return (
    <div className="ph">
      <div style={{ minWidth: 0 }}>
        <div className="crumb">{org ? <><BizDot color={org.color} />{org.name}</> : 'All businesses'}<Icon n="chevR" s={12} />
          <Link href={`/b/${biz}/reports`} style={{ color: 'inherit' }}>Analytics &amp; reports</Link></div>
        <h1>{title}</h1>
        {sub && <div className="faint" style={{ marginTop: 4, fontSize: 12.5 }}>{sub}</div>}
      </div>
      {actions && <div className="ph-actions no-print">{actions}</div>}
    </div>
  );
}

/** Hidden inputs that carry the current tab and filters through the date-range form. */
export function keepParams(p: ReportParams, extra: Record<string, string | null> = {}): Record<string, string> {
  const q = new URLSearchParams(reportQuery(p, { range: null, from: null, to: null, cmp: null, ...extra }).slice(1));
  return Object.fromEntries(q.entries());
}

export function ReportRange({ p, keep }: { p: ReportParams; keep: Record<string, string> }) {
  return <RangeBar preset={p.range.preset} from={p.range.from} to={p.range.to} compare={p.compare} keep={keep}
    label={`${p.range.from} → ${p.range.to}${p.compare ? ` · vs ${p.range.prev.from} → ${p.range.prev.to}` : ''}`} />;
}

export function ReportTabs({ biz, p, tabs }: { biz: string; p: ReportParams; tabs: readonly (typeof TABS)[number][] }) {
  return (
    <nav className="rtabs no-print" aria-label="Reports">
      {tabs.map((t) => (
        <Link key={t.key} className={`chip ${p.tab === t.key ? 'on' : ''}`} aria-current={p.tab === t.key ? 'page' : undefined}
          href={`/b/${biz}/reports${reportQuery(p, { tab: t.key === 'performance' ? null : t.key, seg: null })}`}>{t.label}</Link>
      ))}
    </nav>
  );
}

/** Filters (GET form, works without JavaScript). */
export function FilterBar({ biz, p, opts, businesses, group }: { biz: string; p: ReportParams; opts: FilterOptions; businesses: BusinessRef[]; group: boolean }) {
  const f = p.filters;
  const n = [f.orgId, f.campaignId, f.mailboxId, f.tag, f.ownerId].filter(Boolean).length;
  const bizName = (id: string) => businesses.find((b) => b.id === id)?.name ?? '';
  const inOrg = <T extends { orgId: string }>(xs: T[]) => (f.orgId ? xs.filter((x) => x.orgId === f.orgId) : xs);
  const applies = TAB_FILTERS[p.tab];
  const ignored = (['orgId', 'campaignId', 'mailboxId', 'tag', 'ownerId'] as const).filter((k) => f[k] && !applies.includes(k));
  const keep = keepParams(p, { org: null, campaign: null, mailbox: null, tag: null, owner: null });
  return (
    <details className="more rfilters no-print" open={n > 0}>
      <summary>Filters{n > 0 && <span className="tag" style={{ marginLeft: 6 }}>{n} active</span>}
        {ignored.length > 0 && <span className="faint" style={{ fontWeight: 400, fontSize: 12 }}>· some filters do not apply to this report</span>}</summary>
      <form method="get" className="form-grid" style={{ padding: '4px 14px 14px' }}>
        {Object.entries(keep).map(([k, v]) => <input key={k} type="hidden" name={k} value={v} />)}
        {p.range.preset === 'custom' && <><input type="hidden" name="range" value="custom" /><input type="hidden" name="from" value={p.range.from} /><input type="hidden" name="to" value={p.range.to} /></>}
        {p.range.preset !== 'custom' && p.range.preset !== '30d' && <input type="hidden" name="range" value={p.range.preset} />}
        {!p.compare && <input type="hidden" name="cmp" value="0" />}
        {group && (
          <label className="field"><span>Business</span>
            <select className="input" name="org" defaultValue={f.orgId ?? ''}>
              <option value="">All businesses</option>
              {businesses.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
            </select></label>
        )}
        <label className="field"><span>Campaign</span>
          <select className="input" name="campaign" defaultValue={f.campaignId ?? ''}>
            <option value="">All campaigns</option>
            {inOrg(opts.campaigns).map((c) => <option key={c.id} value={c.id}>{group ? `${bizName(c.orgId)} · ` : ''}{c.name}</option>)}
          </select></label>
        <label className="field"><span>Mailbox</span>
          <select className="input" name="mailbox" defaultValue={f.mailboxId ?? ''}>
            <option value="">All mailboxes</option>
            {inOrg(opts.mailboxes).map((m) => <option key={m.id} value={m.id}>{m.address}</option>)}
          </select></label>
        <label className="field"><span>Contact tag</span>
          <select className="input" name="tag" defaultValue={f.tag ?? ''}>
            <option value="">Any tag</option>
            {opts.tags.map((t) => <option key={t} value={t}>{t}</option>)}
          </select></label>
        <label className="field"><span>Lead owner</span>
          <select className="input" name="owner" defaultValue={f.ownerId ?? ''}>
            <option value="">Anyone</option>
            {inOrg(opts.owners).map((o) => <option key={o.id} value={o.id}>{group ? `${bizName(o.orgId)} · ` : ''}{o.name}</option>)}
          </select></label>
        <div className="field" style={{ justifyContent: 'flex-end', flexDirection: 'row', gap: 8, alignItems: 'flex-end' }}>
          <button className="btn primary" type="submit">Apply</button>
          {hasFilters(f) && <Link className="btn" href={`/b/${biz}/reports${reportQuery(p, { org: null, campaign: null, mailbox: null, tag: null, owner: null })}`}>Clear</Link>}
        </div>
      </form>
    </details>
  );
}

/** Header shown only when printing (business, report, range, generated time). */
export function PrintHeader({ title, scopeName, p, generatedBy, filters }: { title: string; scopeName: string; p: ReportParams; generatedBy: string; filters: string[] }) {
  const now = new Date().toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Europe/London' });
  return (
    <header className="print-head print-only">
      <div className="print-brand"><span className="logo" aria-hidden="true">S</span>Signal · {scopeName}</div>
      <h1>{title}</h1>
      <div className="print-meta">
        <span>{p.range.label}: {p.range.from} → {p.range.to}</span>
        {p.compare && <span>Compared with {p.range.prev.from} → {p.range.prev.to}</span>}
        {filters.length > 0 && <span>{filters.join(' · ')}</span>}
        <span>Generated {now} (UK time) by {generatedBy}</span>
        <span>Genuine engagement only: bot and scanner clicks excluded</span>
      </div>
    </header>
  );
}
