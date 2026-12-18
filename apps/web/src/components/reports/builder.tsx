import { DIMENSION_LABEL, DIMENSIONS, METRIC_KEYS, METRICS, PRESET_LABEL, RANGE_PRESETS, type ReportConfig } from '@signal/db/reports';
import type { FilterOptions } from '@signal/db';
import Link from 'next/link';
import type { BusinessRef } from '@/lib/auth/actor';
import { Icon } from '../ui';

/** Custom report builder form. "Preview" reloads the page with the definition (GET); "Save" posts it. */
export function ReportBuilder({ biz, config, name, description, opts, businesses, group, id, save, cancel }: {
  biz: string; config: ReportConfig; name: string; description: string; opts: FilterOptions; businesses: BusinessRef[]; group: boolean;
  id?: string; save: (f: FormData) => Promise<void>; cancel: string;
}) {
  const f = config.filters;
  const inOrg = <T extends { orgId: string }>(xs: T[]) => (f.orgId ? xs.filter((x) => x.orgId === f.orgId) : xs);
  const dims = DIMENSIONS.filter((d) => d !== 'business' || group);
  const groups: [string, readonly string[]][] = [
    ['Volume', ['sent', 'delivered', 'deliveryRate']],
    ['Genuine engagement', ['genuineClicks', 'genuineClickRate', 'genuineOpenRate', 'replies', 'replyRate', 'leads', 'won']],
    ['Health', ['bounces', 'bounceRate', 'complaints', 'complaintRate', 'unsubscribes', 'unsubscribeRate', 'botClicks']],
  ];
  const ungrouped = METRIC_KEYS.filter((k) => !groups.some(([, ks]) => ks.includes(k)));
  if (ungrouped.length) groups.push(['Other', ungrouped]);
  return (
    <form method="get" className="card builder">
      <input type="hidden" name="biz" value={biz} />
      {id && <input type="hidden" name="id" value={id} />}
      <div className="builder-sec">
        <h3>1 · Metrics</h3>
        <p className="faint">Rates use delivered emails as the base (bounce rate uses sent). Engagement is genuine only: bot clicks are listed on their own.</p>
        <div className="metric-groups">
          {groups.map(([g, ks]) => (
            <fieldset key={g} className="metric-group">
              <legend>{g}</legend>
              {ks.map((k) => {
                const m = METRICS[k as keyof typeof METRICS];
                return (
                  <label key={k} className="check" title={m.help}>
                    <input type="checkbox" name="m" value={k} defaultChecked={config.metrics.includes(k as never)} />
                    <span>{m.label}</span>
                  </label>
                );
              })}
            </fieldset>
          ))}
        </div>
      </div>
      <div className="builder-sec">
        <h3>2 · Break down by and date range</h3>
        <div className="form-grid">
          <label className="field"><span>Break down by</span>
            <select className="input" name="dim" defaultValue={config.dimension}>
              {dims.map((d) => <option key={d} value={d}>{DIMENSION_LABEL[d]}</option>)}
            </select></label>
          <label className="field"><span>Date range</span>
            <select className="input" name="range" defaultValue={config.range.preset}>
              {RANGE_PRESETS.map((r) => <option key={r} value={r}>{PRESET_LABEL[r]}</option>)}
            </select></label>
          <label className="field"><span>From (custom range)</span><input className="input" type="date" name="from" defaultValue={config.range.from ?? ''} /></label>
          <label className="field"><span>To (custom range)</span><input className="input" type="date" name="to" defaultValue={config.range.to ?? ''} /></label>
        </div>
        <label className="check" style={{ marginTop: 10 }}>
          <input type="checkbox" name="cmp" value="1" defaultChecked={config.compare} />
          <span>Compare with the previous period of the same length</span>
        </label>
        <p className="faint" style={{ marginTop: 6 }}>Presets roll forward: “Last 30 days” always means the 30 days before you open (or receive) the report.</p>
      </div>
      <div className="builder-sec">
        <h3>3 · Filters <span className="faint" style={{ fontWeight: 400 }}>(optional)</span></h3>
        <div className="form-grid">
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
              {inOrg(opts.campaigns).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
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
              {inOrg(opts.owners).map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
            </select></label>
        </div>
      </div>
      <div className="builder-sec">
        <h3>4 · Name</h3>
        <div className="form-grid">
          <label className="field"><span>Report name</span><input className="input" name="name" defaultValue={name} maxLength={120} placeholder="e.g. Pharmacy campaigns by week" /></label>
          <label className="field" style={{ gridColumn: 'span 2' }}><span>Description (optional)</span><input className="input" name="desc" defaultValue={description} maxLength={500} placeholder="What this report is for" /></label>
        </div>
      </div>
      <div className="builder-actions">
        <button className="btn" type="submit"><Icon n="reports" s={14} />Preview</button>
        <button className="btn primary" type="submit" formAction={save} formMethod="post"><Icon n="check" s={14} />{id ? 'Save changes' : 'Save report'}</button>
        <Link className="btn ghost" href={cancel}>Cancel</Link>
        {group && <span className="faint" style={{ fontSize: 12 }}>Saved here, this report is visible to group admins and analysts.</span>}
      </div>
    </form>
  );
}
