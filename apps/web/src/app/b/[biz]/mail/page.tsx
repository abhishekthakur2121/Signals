import { rowsOf, withTenant } from '@signal/db';
import { sql } from 'drizzle-orm';
import Link from 'next/link';
import { Pager } from '@/components/pager';
import { BizDot, Card, Empty, Icon } from '@/components/ui';
import { can } from '@/lib/auth/permissions';
import { db } from '@/lib/db';
import { ago, UUID } from '@/lib/org';
import { countCapped, decodeCursor, finishPage, fmtCount, keyset, likePattern, PAGE_SIZE, pageHref, type KeyKind } from '@/lib/paging';
import { loadDataScope } from '@/lib/scope';

interface Capture {
  id: string; organization_id: string; from_addr: string; to_addr: string; subject: string; created_at: string;
  kind: string; text_body: string | null; html_body: string | null; k_ts?: string;
}
const KEY: KeyKind[] = ['ts', 'uuid'];
type SP = { m?: string; view?: string; q?: string; kind?: string; cursor?: string; dir?: string };

export default async function TestInboxPage({ params, searchParams }: { params: Promise<{ biz: string }>; searchParams: Promise<SP> }) {
  const { biz } = await params;
  const sp = await searchParams;
  const s = await loadDataScope(biz);
  if (!s) return null;
  const allowed = s.scope.orgIds.filter((id) => can(s.actor, id, 'work_leads'));
  const org = s.scope.kind === 'org' ? s.scope.org : null;
  const mode = (process.env.EMAIL_MODE ?? 'capture') === 'smtp' ? 'smtp' : 'capture';
  const head = (
    <div className="ph"><div><div className="crumb">{org ? <><BizDot color={org.color} />{org.name}</> : 'All businesses'}<Icon n="chevR" s={12} />Test inbox</div><h1>Test inbox</h1></div></div>
  );
  if (allowed.length === 0) {
    return <div className="page">{head}<div className="card"><Empty icon="lock" title="Not available for your role" body="The test inbox shows recipient addresses, so it needs the Member, Analyst or Admin role." /></div></div>;
  }

  // Keyset pages of 50, newest first, with search and kind preserved in the URL.
  const q = sp.q?.trim().slice(0, 100) || undefined;
  const kind = sp.kind === 'alert' || sp.kind === 'email' ? sp.kind : undefined;
  const cursor = decodeCursor(sp.cursor, KEY);
  const dir = sp.dir === 'prev' ? 'prev' : 'next';
  const like = likePattern(q);
  const where = sql`organization_id = ANY (${`{${allowed.join(',')}}`}::uuid[])
      AND (${kind ?? null}::text IS NULL OR (${kind ?? null} = 'alert') = (notification_id IS NOT NULL))
      AND (${like}::text IS NULL OR to_addr ILIKE ${like} OR subject ILIKE ${like})`;
  const ks = keyset([sql`created_at`, sql`id`], KEY, cursor, dir);
  const { rows, open, next, prev, total } = await withTenant(db(), { ...s.ctx, orgIds: allowed }, async (tx) => {
    const fetched = rowsOf<Capture>(await tx.execute(sql`
      SELECT id, organization_id, from_addr, to_addr, subject, created_at, created_at::text AS k_ts,
        CASE WHEN notification_id IS NOT NULL THEN 'alert' ELSE 'email' END AS kind, NULL AS text_body, NULL AS html_body
      FROM mail_captures WHERE ${where} AND ${ks.where}
      ORDER BY ${ks.order} LIMIT ${PAGE_SIZE + 1}`));
    const page = finishPage(fetched, PAGE_SIZE, cursor, dir, (r) => [r.k_ts!, r.id]);
    const list = page.rows;
    const pick = sp.m && UUID.test(sp.m) ? sp.m : list[0]?.id;
    const one = pick ? rowsOf<Capture>(await tx.execute(sql`
      SELECT id, organization_id, from_addr, to_addr, subject, created_at, text_body, html_body,
        CASE WHEN notification_id IS NOT NULL THEN 'alert' ELSE 'email' END AS kind
      FROM mail_captures WHERE id = ${pick}`))[0] ?? null : null;
    return { rows: list, open: one, next: page.next, prev: page.prev, total: await countCapped(tx, sql`FROM mail_captures WHERE ${where}`) };
  });
  const bizOf = (id: string) => s.actor.directory.find((b) => b.id === id);
  const view = !open?.html_body || sp.view === 'text' ? 'text' : sp.view === 'source' ? 'source' : 'html';
  // Links open in a new tab, like a mail client. The sandbox stops scripts in the email running here.
  const srcdoc = open?.html_body ? `<base target="_blank">${open.html_body}` : '';
  const path = `/b/${biz}/mail`;
  const keep = { q, kind, cursor: sp.cursor, dir: sp.dir === 'prev' ? 'prev' : undefined };
  const href = (m: string, v?: string) => pageHref(path, { ...keep, m, view: v });
  const qs = (patch: Record<string, string | undefined>) => pageHref(path, { q, kind, ...patch });
  const pageAt = (c: string, d: 'next' | 'prev') => pageHref(path, { q, kind, cursor: c, dir: d === 'prev' ? 'prev' : undefined });
  const filtered = Boolean(q || kind);

  return (
    <div className="page">
      {head}
      <div className={`banner ${mode === 'capture' ? 'info' : 'warn'}`}><Icon n={mode === 'capture' ? 'inbox' : 'alert'} s={14} />
        {mode === 'capture'
          ? <span><b>Test mode (EMAIL_MODE=capture).</b> Nothing is sent to anyone. Campaign emails, follow-ups and lead alerts to owners all land here instead.</span>
          : <span><b>Live sending is on.</b> Emails go out for real (to allowed addresses only), so this inbox only shows emails captured before the switch.</span>}
      </div>
      <div className="banner"><Icon n="info" s={14} /><span>To test like a real person, wait about 5 minutes after an email arrives, then click a link in it. Clicks in the first minute look like a security scanner and are not counted as genuine. Viewing an email here does not count as an open (the app blocks tracking images in the preview).</span></div>

      <div className="filters" role="tablist" aria-label="Email kind">
        <Link role="tab" aria-selected={!kind} className={`chip ${!kind ? 'on' : ''}`} href={qs({ kind: undefined })}>All</Link>
        <Link role="tab" aria-selected={kind === 'email'} className={`chip ${kind === 'email' ? 'on' : ''}`} href={qs({ kind: 'email' })}>Campaign emails</Link>
        <Link role="tab" aria-selected={kind === 'alert'} className={`chip ${kind === 'alert' ? 'on' : ''}`} href={qs({ kind: 'alert' })}>Owner alerts</Link>
        <span className="faint" style={{ fontSize: 12, alignSelf: 'center' }}>{fmtCount(total)} {total.n === 1 ? 'email' : 'emails'}</span>
        <form method="get" style={{ marginLeft: 'auto', display: 'flex', gap: 6 }}>
          {kind && <input type="hidden" name="kind" value={kind} />}
          <input className="input" name="q" defaultValue={q ?? ''} placeholder="Recipient or subject" aria-label="Search the test inbox" style={{ width: 220 }} />
          <button className="btn" type="submit"><Icon n="search" s={14} />Search</button>
        </form>
      </div>

      {rows.length === 0 && filtered ? (
        <div className="card"><Empty icon="inbox" title="No emails match" body="Try another filter or clear the search." /></div>
      ) : rows.length === 0 ? (
        <div className="card"><Empty icon="inbox" title="No emails yet" body={<>Start a <Link href={`/b/${biz}/campaigns/new`}>campaign</Link>. The worker sends one email every few seconds per mailbox, and each appears here.</>} /></div>
      ) : (
        <div style={{ display: 'grid', gridTemplateColumns: 'minmax(260px, 360px) 1fr', gap: 16, alignItems: 'start' }}>
          <Card pad={false}>
            <div style={{ maxHeight: '72vh', overflowY: 'auto' }}>
              {rows.map((r) => {
                const b = bizOf(r.organization_id);
                return (
                  <Link key={r.id} href={href(r.id)} className="row-link" style={{ display: 'block', padding: '10px 14px', borderBottom: '1px solid var(--line)', background: r.id === open?.id ? 'var(--hover)' : undefined, color: 'var(--text)' }}>
                    <div style={{ display: 'flex', gap: 6, alignItems: 'center', fontSize: 12 }} className="faint">
                      {b && !org && <BizDot color={b.color} />}<span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>To {r.to_addr}</span>
                      <span style={{ marginLeft: 'auto', whiteSpace: 'nowrap' }}>{ago(r.created_at)}</span>
                    </div>
                    <div style={{ fontWeight: 500, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {r.kind === 'alert' && <span className="pill warn" style={{ marginRight: 6 }}>Owner alert</span>}{r.subject}
                    </div>
                  </Link>
                );
              })}
            </div>
            <Pager prev={prev} next={next} href={pageAt} first={sp.cursor && !prev ? qs({}) : null} />
          </Card>
          {open && (
            <Card title={open.subject} sub={<>From {open.from_addr} · To {open.to_addr} · {new Date(open.created_at).toLocaleString('en-GB', { timeZone: 'Europe/London' })}</>}
              right={open.html_body ? (
                <div className="filters">
                  <Link className={`chip ${view === 'html' ? 'on' : ''}`} href={href(open.id)}>Email</Link>
                  <Link className={`chip ${view === 'text' ? 'on' : ''}`} href={href(open.id, 'text')}>Plain text</Link>
                  <Link className={`chip ${view === 'source' ? 'on' : ''}`} href={href(open.id, 'source')}>HTML source</Link>
                </div>) : undefined}>
              {view === 'html'
                ? <iframe title="Email preview" className="mail-frame" sandbox="allow-popups allow-popups-to-escape-sandbox" srcDoc={srcdoc} style={{ width: '100%', minHeight: '60vh', border: '1px solid var(--line)', borderRadius: 8, background: '#fff' }} />
                : <pre className="pre" style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-all' }}>{view === 'source' ? open.html_body : open.text_body ?? '(no plain-text part)'}</pre>}
            </Card>
          )}
        </div>
      )}
    </div>
  );
}
