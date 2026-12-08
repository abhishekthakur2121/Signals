import Link from 'next/link';
import { BizDot, Card, Empty, Icon } from '@/components/ui';
import { can } from '@/lib/auth/permissions';
import { env } from '@/lib/env';
import { leadSettings, listOwners } from '@/lib/leads';
import { ago, FORBIDDEN } from '@/lib/org';
import { loadDataScope } from '@/lib/scope';
import { addOwnerAction, createFormAction, saveThresholdsAction, toggleFormAction, toggleOwnerAction } from '../actions';

const DONE: Record<string, string> = { owner: 'Owner saved. New leads will be shared with them in turn.', threshold: 'Scoring saved.', form: 'Website form created. Copy the code below into your website.' };
const ERR: Record<string, string> = { owner: 'Enter a name and a valid email address.', threshold: 'Use whole numbers; the hot score must be at least the lead score.', form: 'Check the thank-you page address (it must start with https://).', forbidden: FORBIDDEN };

function snippet(action: string) {
  return `<form action="${action}" method="post">
  <input name="first_name" placeholder="First name" required>
  <input name="last_name" placeholder="Last name">
  <input name="email" type="email" placeholder="Work email" required>
  <input name="company" placeholder="Company">
  <textarea name="message" placeholder="How can we help?"></textarea>
  <label><input type="checkbox" name="consent"> Send me occasional news by email. I can unsubscribe at any time.</label>
  <!-- Spam trap: keep this field hidden. People never fill it in; bots do. -->
  <div style="position:absolute;left:-10000px" aria-hidden="true"><input name="website" tabindex="-1" autocomplete="off"></div>
  <button type="submit">Send</button>
</form>`;
}

export default async function LeadSetupPage({ params, searchParams }: { params: Promise<{ biz: string }>; searchParams: Promise<{ done?: string; error?: string }> }) {
  const { biz } = await params;
  const sp = await searchParams;
  const s = await loadDataScope(biz);
  if (!s) return null;
  if (s.scope.kind !== 'org') {
    return (
      <div className="page"><div className="ph"><div><div className="crumb">Leads</div><h1>Lead setup</h1></div></div>
        <Card title="Choose a business" sub="Owners, scoring and website forms are set per business.">
          <div className="filters">{s.scope.businesses.map((b) => <Link key={b.id} className="btn" href={`/b/${b.slug}/leads/setup`}><BizDot color={b.color} />{b.name}</Link>)}</div>
        </Card></div>
    );
  }
  const org = s.scope.org;
  if (!can(s.actor, org.id, 'manage')) return <div className="page"><div className="card"><Empty icon="lock" title="Owner or Admin role needed" body={FORBIDDEN} /></div></div>;
  const [owners, settings] = await Promise.all([listOwners(s.ctx, org.id), leadSettings(s.ctx, org.id)]);
  const track = (env().TRACK_ORIGIN ?? 'http://localhost:3100').replace(/\/$/, '');
  const hidden = <input type="hidden" name="biz" value={biz} />;

  return (
    <div className="page">
      <div className="ph"><div>
        <div className="crumb"><BizDot color={org.color} />{org.name}<Icon n="chevR" s={12} /><Link href={`/b/${biz}/leads`}>Leads</Link><Icon n="chevR" s={12} />Setup</div>
        <h1>Owners, scoring & website forms</h1>
      </div></div>
      {sp.done && DONE[sp.done] && <div className="banner ok"><Icon n="check" s={14} /><span>{DONE[sp.done]}</span></div>}
      {sp.error && ERR[sp.error] && <div className="banner warn"><Icon n="alert" s={14} /><span>{ERR[sp.error]}</span></div>}

      <Card title="Lead owners" sub="New leads go to the active owner who received one least recently (round robin). Each owner is emailed the details straight away.">
        {owners.length ? (
          <table className="t" style={{ marginBottom: 14 }}>
            <thead><tr><th>Name</th><th>Email (alerts go here)</th><th className="r">Open leads</th><th className="r">All leads</th><th>Last lead</th><th /></tr></thead>
            <tbody>{owners.map((o) => (
              <tr key={o.id}>
                <td style={{ fontWeight: 500 }}>{o.name}{!o.active && <span className="tag" style={{ marginLeft: 6 }}>paused</span>}</td>
                <td>{o.email}{o.email.endsWith('@example.com') && <span className="pill warn" style={{ marginLeft: 6 }}>placeholder: change it</span>}</td>
                <td className="r">{o.open}</td><td className="r">{o.leads}</td><td className="faint">{ago(o.lastAssignedAt)}</td>
                <td className="r"><form action={toggleOwnerAction}>{hidden}<input type="hidden" name="owner" value={o.id} />
                  <button className="btn" type="submit">{o.active ? 'Pause' : 'Resume'}</button></form></td>
              </tr>
            ))}</tbody>
          </table>
        ) : <div className="banner warn" style={{ marginBottom: 14 }}><Icon n="alert" s={14} /><span>No owners yet: leads will wait without an owner. Add at least one person below.</span></div>}
        <form action={addOwnerAction} className="form-grid">
          {hidden}
          <label className="field"><span>Name</span><input className="input" name="name" required maxLength={120} placeholder="Jonathan Smith" /></label>
          <label className="field"><span>Email</span><input className="input" name="email" type="email" required maxLength={320} placeholder="jonathan@yourcompany.com" />
            <small>Re-adding an existing email updates the name.</small></label>
          <div className="field" style={{ justifyContent: 'flex-end' }}><button className="btn primary" type="submit"><Icon n="plus" s={14} />Add owner</button></div>
        </form>
      </Card>

      <Card title="Scoring" sub="Only genuine engagement scores: first genuine click 30, each other link clicked 10, a person opening 5, a reply 50, a website enquiry 60. Bot clicks score 0.">
        <form action={saveThresholdsAction} className="form-grid">
          {hidden}
          <label className="field"><span>Becomes a lead (and gets an owner) at</span><input className="input" name="lead_threshold" type="number" min={1} max={500} defaultValue={settings.thresholds.lead_threshold} required />
            <small>30 = the first genuine click. Replies and website enquiries always get an owner.</small></label>
          <label className="field"><span>Marked hot at</span><input className="input" name="hot_threshold" type="number" min={1} max={1000} defaultValue={settings.thresholds.hot_threshold} required /></label>
          <div className="field" style={{ justifyContent: 'flex-end' }}><button className="btn" type="submit">Save scoring</button></div>
        </form>
      </Card>

      <Card title="Website forms (inbound leads)" sub="Put this form on your website. Each enquiry creates or updates the contact, becomes a lead with an owner, and the owner is emailed the message.">
        {settings.forms.map((f) => (
          <div key={f.id} style={{ borderBottom: '1px solid var(--line)', paddingBottom: 14, marginBottom: 14 }}>
            <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap', marginBottom: 8 }}>
              <b>{f.name}</b>{!f.active && <span className="tag">off</span>}
              <span className="faint" style={{ fontSize: 12 }}>{f.submissions} enquiries · contacts saved as {f.recipient_type}{f.send_ack ? ' · sends a thank-you email' : ''}</span>
              <form action={toggleFormAction} style={{ marginLeft: 'auto' }}>{hidden}<input type="hidden" name="form" value={f.id} />
                <button className="btn" type="submit">{f.active ? 'Switch off' : 'Switch on'}</button></form>
            </div>
            <pre className="pre" aria-label={`HTML code for ${f.name}`}>{snippet(`${track}/f/${f.public_key}`)}</pre>
          </div>
        ))}
        <details>
          <summary className="btn" style={{ display: 'inline-flex' }}><Icon n="plus" s={14} />New website form</summary>
          <form action={createFormAction} className="form-grid" style={{ marginTop: 12 }}>
            {hidden}
            <label className="field"><span>Name</span><input className="input" name="name" maxLength={120} placeholder="Contact us page" /></label>
            <label className="field"><span>People who use it are</span>
              <select className="input" name="recipient_type" defaultValue="corporate">
                <option value="corporate">Business contacts (company email)</option>
                <option value="individual">Individuals / sole traders</option>
                <option value="unknown">Not sure (no marketing until checked)</option>
              </select></label>
            <label className="field"><span>Thank-you page (optional)</span><input className="input" name="success_url" type="url" placeholder="https://yourcompany.com/thanks" /></label>
            <label className="check field wide"><input type="checkbox" name="send_ack" /> Email the person a short thank-you naming their owner</label>
            <div className="field"><button className="btn primary" type="submit">Create form</button></div>
          </form>
        </details>
        <p className="faint" style={{ fontSize: 12, marginTop: 12 }}>The hidden <code>website</code> field catches spam bots: anything that fills it in is thanked and discarded. Marketing consent is only recorded when the box is ticked.</p>
      </Card>
    </div>
  );
}
