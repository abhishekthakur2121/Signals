import { audiencePreview, rowsOf, withTenant } from '@signal/db';
import { sql } from 'drizzle-orm';
import Link from 'next/link';
import { BizDot, Card, Empty, Icon, fmt } from '@/components/ui';
import { can } from '@/lib/auth/permissions';
import { db } from '@/lib/db';
import { env } from '@/lib/env';
import { FORBIDDEN } from '@/lib/org';
import { loadDataScope } from '@/lib/scope';
import { createCampaignAction } from '../actions';

const ERRORS: Record<string, string> = {
  missing: 'Give the campaign a name and choose a template and a sending mailbox.',
  confirm: 'Tick the box to confirm before starting.',
  track: 'TRACK_ORIGIN is not set, so links cannot be tracked. Set it in apps/web/.env.local (npm run stack does this for you).',
  variants: 'An A/B test needs at least two different subject lines (or leave them all empty).',
  ab: 'Auto-winner needs a test portion of 5–90% and a wait of 1–336 hours.',
  window: 'The send window needs at least one day and an end time after the start time.',
  forbidden: FORBIDDEN,
};
const DAYS = [[1, 'Mon'], [2, 'Tue'], [3, 'Wed'], [4, 'Thu'], [5, 'Fri'], [6, 'Sat'], [0, 'Sun']] as const;

export default async function NewCampaignPage({ params, searchParams }: { params: Promise<{ biz: string }>; searchParams: Promise<{ tag?: string; error?: string }> }) {
  const { biz } = await params;
  const sp = await searchParams;
  const s = await loadDataScope(biz);
  if (!s) return null;
  if (s.scope.kind !== 'org') {
    return (
      <div className="page"><div className="ph"><div><div className="crumb">Campaigns</div><h1>New campaign</h1></div></div>
        <Card title="Choose a business" sub="A campaign belongs to one business and sends from its mailboxes.">
          <div className="filters">{s.scope.businesses.map((b) => <Link key={b.id} className="btn" href={`/b/${b.slug}/campaigns/new`}><BizDot color={b.color} />{b.name}</Link>)}</div>
        </Card></div>
    );
  }
  const org = s.scope.org;
  const head = <div className="ph"><div><div className="crumb"><BizDot color={org.color} />{org.name}<Icon n="chevR" s={12} /><Link href={`/b/${biz}/campaigns`}>Campaigns</Link><Icon n="chevR" s={12} />New</div><h1>New campaign</h1></div></div>;
  if (!can(s.actor, org.id, 'manage')) {
    return <div className="page">{head}<div className="card"><Empty icon="lock" title="Only owners and admins can start campaigns" body={FORBIDDEN} /></div></div>;
  }
  const tag = sp.tag?.trim().slice(0, 100) || null;
  const data = await withTenant(db(), s.ctx, async (tx) => ({
    templates: rowsOf<{ id: string; name: string; subject: string }>(await tx.execute(sql`SELECT id, name, subject FROM templates WHERE organization_id = ${org.id} ORDER BY updated_at DESC`)),
    mailboxes: rowsOf<{ id: string; address: string; display_name: string; daily_limit: number; status: string }>(await tx.execute(sql`SELECT id, address, display_name, daily_limit, status FROM mailboxes WHERE organization_id = ${org.id} ORDER BY address`)),
    tags: rowsOf<{ tag: string; n: number }>(await tx.execute(sql`SELECT t AS tag, count(*)::int AS n FROM contacts, unnest(tags) t WHERE organization_id = ${org.id} AND status = 'active' GROUP BY t ORDER BY t`)),
    audience: await audiencePreview(tx, org.id, tag),
  }));
  const active = data.mailboxes.filter((m) => m.status === 'active');
  const mode = (process.env.EMAIL_MODE ?? 'capture') === 'smtp' ? 'smtp' : 'capture';
  const x = data.audience.excluded;
  const reasons = [
    [x.notActive, 'unsubscribed, bounced or suppressed status'],
    [x.unknownType, 'not marked as company or individual'],
    [x.noBasis, 'no lawful basis recorded'],
    [x.individualNoConsent, 'individuals without consent or soft opt-in (PECR)'],
    [x.suppressed, 'on the suppression list'],
  ].filter(([n]) => (n as number) > 0) as [number, string][];

  return (
    <div className="page">
      {head}
      {sp.error && <div className="banner warn"><Icon n="alert" s={14} /><span>{ERRORS[sp.error] ?? sp.error}</span></div>}
      <div className={`banner ${mode === 'capture' ? 'info' : 'warn'}`}><Icon n={mode === 'capture' ? 'inbox' : 'alert'} s={14} />
        {mode === 'capture'
          ? <span><b>Test mode.</b> Nothing leaves this computer: every email lands in the <Link href={`/b/${biz}/mail`}>Test inbox</Link>, where you can open it and click links like a recipient would.</span>
          : <span><b>Live sending is on</b> (EMAIL_MODE=smtp). Emails really go out, but only to addresses on EMAIL_ALLOWLIST unless EMAIL_ALLOW_ALL=1.</span>}
      </div>

      {(data.templates.length === 0 || active.length === 0) && (
        <div className="card"><Empty icon="alert" title="Two things are needed first" body={<>
          {data.templates.length === 0 && <div>Create a <Link href={`/b/${biz}/templates`}>template</Link>.</div>}
          {active.length === 0 && <div>Add an active <Link href={`/b/${biz}/domains`}>sending mailbox</Link>.</div>}
        </>} /></div>
      )}

      <Card title="1. Audience" sub="Pick contacts by tag. Everyone is checked against status, lawful basis and the suppression list before anything is queued, and again just before each email is sent.">
        <form method="get" className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
          <select className="input" name="tag" defaultValue={tag ?? ''} style={{ minWidth: 220 }}>
            <option value="">All active contacts</option>
            {data.tags.map((t) => <option key={t.tag} value={t.tag}>{t.tag} ({fmt(t.n)})</option>)}
          </select>
          <button className="btn" type="submit">Check audience</button>
        </form>
        <div style={{ marginTop: 12 }}>
          <b style={{ fontSize: 18 }}>{fmt(data.audience.eligible)}</b> of {fmt(data.audience.total)} contacts can be emailed.
          {reasons.length > 0 && <ul className="faint" style={{ margin: '6px 0 0 18px', fontSize: 12.5 }}>{reasons.map(([n, r]) => <li key={r}>{fmt(n)} left out: {r}</li>)}</ul>}
        </div>
      </Card>

      <Card title="2. Email and sender">
        <form action={createCampaignAction} className="form-grid">
          <input type="hidden" name="biz" value={biz} />
          <input type="hidden" name="tag" value={tag ?? ''} />
          <label className="field wide"><span>Campaign name</span><input className="input" name="name" required maxLength={200} placeholder="e.g. December intro — facilities managers" /></label>
          <label className="field"><span>Template</span>
            <select className="input" name="template" required defaultValue="">
              <option value="" disabled>Choose…</option>
              {data.templates.map((t) => <option key={t.id} value={t.id}>{t.name} — {t.subject}</option>)}
            </select></label>
          <label className="field"><span>Send from</span>
            <select className="input" name="mailbox" required defaultValue={active.length === 1 ? active[0]!.id : ''}>
              <option value="" disabled>Choose…</option>
              {active.map((m) => <option key={m.id} value={m.id}>{m.display_name} &lt;{m.address}&gt; · {m.daily_limit}/day</option>)}
            </select></label>
          <fieldset className="field wide" style={{ border: '1px solid var(--line)', borderRadius: 8, padding: '10px 12px' }}>
            <legend style={{ fontSize: 12.5, fontWeight: 500, padding: '0 4px' }}>Send window (optional)</legend>
            <label className="check"><input type="checkbox" name="window_on" /> Only send during these hours in each recipient&apos;s own time zone</label>
            <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center', marginTop: 6 }}>
              {DAYS.map(([v, l]) => <label key={v} className="check" style={{ alignItems: 'center' }}><input type="checkbox" name="window_days" value={v} defaultChecked={v >= 1 && v <= 5} />{l}</label>)}
              <input className="input" type="time" name="window_start" defaultValue="09:00" aria-label="Window start" style={{ width: 110 }} />
              <span className="faint">to</span>
              <input className="input" type="time" name="window_end" defaultValue="17:00" aria-label="Window end" style={{ width: 110 }} />
            </div>
            <small>Contacts without a time zone use the business time zone (set on the <Link href={`/b/${biz}/deliverability`}>Deliverability</Link> page). Emails outside the window wait for the next one.</small>
          </fieldset>
          <fieldset className="field wide" style={{ border: '1px solid var(--line)', borderRadius: 8, padding: '10px 12px' }}>
            <legend style={{ fontSize: 12.5, fontWeight: 500, padding: '0 4px' }}>A/B subject test (optional)</legend>
            <small>Enter 2–4 subject lines to test instead of the template subject. Recipients are split evenly. Placeholders such as {'{{first_name|there}}'} work.</small>
            <div className="form-grid" style={{ marginTop: 6 }}>
              {[1, 2, 3, 4].map((i) => <input key={i} className="input" name={`subject_${i}`} maxLength={250} placeholder={`Subject ${String.fromCharCode(64 + i)}${i > 2 ? ' (optional)' : ''}`} aria-label={`Subject ${String.fromCharCode(64 + i)}`} />)}
            </div>
            <label className="check" style={{ marginTop: 8 }}><input type="checkbox" name="ab_auto" /> Pick a winner automatically: test on
              <input className="input" type="number" name="ab_test_pct" min={5} max={90} defaultValue={20} style={{ width: 70 }} aria-label="Test portion percent" />% of recipients, wait
              <input className="input" type="number" name="ab_wait_hours" min={1} max={336} defaultValue={4} style={{ width: 70 }} aria-label="Hours to wait" /> hours, then send the rest with the subject that got the best genuine-click rate.</label>
          </fieldset>
          <div className="field wide">
            <ul className="faint" style={{ margin: '0 0 0 18px', fontSize: 12.5 }}>
              <li>Every link is tracked, and a hidden bot-trap link is added to each email. Clicks on it mark the clicker as a bot.</li>
              <li>Sending respects each mailbox&apos;s daily limit and spacing, so large audiences go out over several days.</li>
              <li>The prebuilt follow-ups (no engagement, opened but no click) start after each email is sent. Change them under <Link href={`/b/${biz}/workflows`}>Workflows</Link>.</li>
            </ul>
          </div>
          <label className="check field wide"><input type="checkbox" name="confirm" value="yes" required /> Queue this campaign to {fmt(data.audience.eligible)} {data.audience.eligible === 1 ? 'person' : 'people'}{tag ? ` tagged “${tag}”` : ''} and start sending.</label>
          <div className="form-actions"><button className="btn primary" type="submit" disabled={data.audience.eligible === 0 || data.templates.length === 0 || active.length === 0}>Start campaign</button>
            <Link className="btn" href={`/b/${biz}/campaigns`}>Cancel</Link></div>
        </form>
      </Card>
      {!env().TRACK_ORIGIN && <div className="banner warn"><Icon n="alert" s={14} /><span>{ERRORS.track}</span></div>}
    </div>
  );
}
