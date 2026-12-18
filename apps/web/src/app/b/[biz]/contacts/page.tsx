import Link from 'next/link';
import { Pager } from '@/components/pager';
import { BizDot, Card, Empty, Icon, fmt } from '@/components/ui';
import { can } from '@/lib/auth/permissions';
import { BASIS_LABEL, listContacts } from '@/lib/contacts';
import { ago, FORBIDDEN } from '@/lib/org';
import { fmtCount, fmtTab, pageHref } from '@/lib/paging';
import { loadDataScope } from '@/lib/scope';
import { addContactAction } from './actions';
import { ImportForm } from './import-form';

const TABS = [
  { key: 'active', label: 'Active' }, { key: 'unsubscribed', label: 'Unsubscribed' }, { key: 'bounced', label: 'Bounced' },
  { key: 'suppressed', label: 'Suppressed' }, { key: 'erased', label: 'Erased' }, { key: 'all', label: 'All' },
];
const STATUS_PILL: Record<string, string> = { active: 'ok', unsubscribed: 'warn', bounced: 'fail', complained: 'fail', suppressed: 'warn' };
const ERR: Record<string, string> = {
  contact: 'Enter a valid email address and choose who they are and the lawful basis.',
  erased: 'That address belongs to an erased contact (a GDPR erasure request), so it was not re-added.',
  nofile: 'Choose a CSV file to import.',
  header: 'The first row must name the columns, and one of them must be "email".',
  basis: 'Choose who the people are and the lawful basis for the whole file.',
  forbidden: FORBIDDEN,
};

type SP = { status?: string; q?: string; tag?: string; cursor?: string; dir?: string; done?: string; error?: string; warn?: string };

function BasisFields({ prefix }: { prefix: string }) {
  return (
    <>
      <label className="field"><span>These people are</span>
        <select className="input" name="recipient_type" defaultValue="corporate" id={`${prefix}-type`}>
          <option value="corporate">Business contacts (company email)</option>
          <option value="individual">Individuals / sole traders</option>
          <option value="unknown">Not sure (no marketing until checked)</option>
        </select></label>
      <label className="field"><span>Lawful basis</span>
        <select className="input" name="lawful_basis" defaultValue="legitimate_interests" id={`${prefix}-basis`}>
          <option value="legitimate_interests">Legitimate interests (B2B outreach)</option>
          <option value="consent">Consent (they opted in)</option>
          <option value="soft_opt_in">Soft opt-in (existing customer)</option>
          <option value="contract">Contract</option>
        </select>
        <small>Individuals and sole traders need consent or soft opt-in under PECR.</small></label>
    </>
  );
}

export default async function ContactsPage({ params, searchParams }: { params: Promise<{ biz: string }>; searchParams: Promise<SP> }) {
  const { biz } = await params;
  const sp = await searchParams;
  const s = await loadDataScope(biz);
  if (!s) return null;
  if (s.scope.kind !== 'org') {
    return (
      <div className="page"><div className="ph"><div><div className="crumb">All businesses</div><h1>Contacts</h1></div></div>
        <Card title="Choose a business" sub="Contacts are kept separately for each business.">
          <div className="filters">{s.scope.businesses.map((b) => <Link key={b.id} className="btn" href={`/b/${b.slug}/contacts`}><BizDot color={b.color} />{b.name}</Link>)}</div>
        </Card></div>
    );
  }
  const org = s.scope.org;
  if (!can(s.actor, org.id, 'view_recipients') && !can(s.actor, org.id, 'work_leads')) {
    return <div className="page"><div className="card"><Empty icon="lock" title="You can't see people in this business" body={FORBIDDEN} /></div></div>;
  }
  const canEdit = can(s.actor, org.id, 'edit');
  const status = TABS.some((t) => t.key === sp.status) ? sp.status! : 'active';
  const q = sp.q?.trim().slice(0, 100) || undefined;
  const tag = sp.tag?.trim().slice(0, 40) || undefined;
  const { rows, total, all, counts, tags, tagsSampled, next, prev } = await listContacts(s.ctx, {
    status: status === 'all' ? undefined : status, q, tag, cursor: sp.cursor, dir: sp.dir === 'prev' ? 'prev' : 'next',
  });
  // Changing a filter always goes back to the first page; paging keeps every filter.
  const qs = (patch: Partial<Record<'status' | 'q' | 'tag', string | undefined>>) => pageHref(`/b/${biz}/contacts`, { status, q, tag, ...patch });
  const pageAt = (cursor: string, dir: 'next' | 'prev') => pageHref(`/b/${biz}/contacts`, { status, q, tag, cursor, dir: dir === 'prev' ? 'prev' : undefined });
  const hidden = <input type="hidden" name="biz" value={biz} />;

  return (
    <div className="page">
      <div className="ph">
        <div><div className="crumb"><BizDot color={org.color} />{org.name}<Icon n="chevR" s={12} />Contacts</div><h1>Contacts</h1></div>
      </div>

      {sp.done === 'added' && <div className="banner ok"><Icon n="check" s={14} /><span>Contact added.</span></div>}
      {sp.done === 'updated' && <div className="banner ok"><Icon n="check" s={14} /><span>That person was already a contact. Missing details and tags were filled in; their status was not changed.</span></div>}
      {sp.warn === 'pecr' && (
        <div className="banner warn"><Icon n="alert" s={14} />
          <span>You saved individuals under legitimate interests. Under PECR, marketing emails to individuals and sole traders need consent or a soft opt-in. They were saved, but check the basis before including them in a campaign.</span></div>
      )}
      {sp.error && ERR[sp.error] && <div className="banner warn"><Icon n="alert" s={14} /><span>{ERR[sp.error]}</span></div>}

      <div className="filters" role="tablist" aria-label="Contact status">
        {TABS.map((t) => (
          <Link key={t.key} role="tab" aria-selected={status === t.key} className={`chip ${status === t.key ? 'on' : ''}`} href={qs({ status: t.key })}>
            {t.label}<span className="n">{fmtTab(t.key === 'all' ? all : counts[t.key])}</span>
          </Link>
        ))}
        <form method="get" style={{ marginLeft: 'auto', display: 'flex', gap: 6 }}>
          <input type="hidden" name="status" value={status} />
          {tag && <input type="hidden" name="tag" value={tag} />}
          <input className="input" name="q" defaultValue={q ?? ''} placeholder="Name, email or company" aria-label="Search contacts" style={{ width: 220 }} />
          <button className="btn" type="submit"><Icon n="search" s={14} />Search</button>
        </form>
      </div>
      {tags.length > 0 && (
        <div className="filters" aria-label="Tags">
          <Link className={`chip ${!tag ? 'on' : ''}`} href={qs({ tag: undefined })}>Any tag</Link>
          {tags.map((t) => <Link key={t.tag} className={`chip ${tag === t.tag ? 'on' : ''}`} href={qs({ tag: t.tag })}>{t.tag}{!tagsSampled && <span className="n">{fmt(t.n)}</span>}</Link>)}
        </div>
      )}

      <Card pad={false} title={`${fmtCount(total)} ${total.n === 1 ? 'contact' : 'contacts'}`}
        sub={total.n > rows.length ? `Newest first, 50 per page.${total.exact ? '' : ' The total is an estimate.'} Search or pick a tag to narrow it down.` : undefined}>
        {rows.length ? (
          <div className="scroll-x"><table className="t">
            <thead><tr><th>Person</th><th>Status</th><th>Type</th><th>Lawful basis</th><th>Tags</th><th>Added</th></tr></thead>
            <tbody>{rows.map((r) => {
              const name = [r.firstName, r.lastName].filter(Boolean).join(' ');
              return (
                <tr key={r.id}>
                  <td>
                    <div style={{ fontWeight: 500 }}>{r.status === 'erased' ? <span className="faint">Erased contact</span> : name || r.email}
                      {r.leadId && <Link href={`/b/${biz}/leads/${r.leadId}`} className="tag" style={{ marginLeft: 6 }} title="Open the lead">lead</Link>}</div>
                    {r.status !== 'erased' && <div className="faint" style={{ fontSize: 11.5 }}>{r.company ? `${r.company} · ` : ''}{name ? r.email : ''}</div>}
                  </td>
                  <td><span className={`pill ${STATUS_PILL[r.status] ?? ''}`} style={{ textTransform: 'capitalize' }}>{r.status}</span></td>
                  <td style={{ textTransform: 'capitalize' }}>{r.recipientType}
                    {r.recipientType === 'individual' && r.lawfulBasis === 'legitimate_interests' && <span className="pill warn" style={{ marginLeft: 6 }} title="Individuals need consent or soft opt-in for marketing (PECR)">check basis</span>}</td>
                  <td>{r.lawfulBasis ? BASIS_LABEL[r.lawfulBasis] ?? r.lawfulBasis : <span className="faint">—</span>}</td>
                  <td>{r.tags.map((t) => <Link key={t} href={qs({ tag: t })} className="tag" style={{ marginRight: 4 }}>{t}</Link>)}</td>
                  <td className="faint">{ago(r.createdAt)}</td>
                </tr>
              );
            })}</tbody>
          </table></div>
        ) : (
          <Empty icon="contacts" title="No contacts here" body={all.n ? 'Try another tab or clear the search.' : 'Add a contact or import a CSV file below.'} />
        )}
        <Pager prev={prev} next={next} href={pageAt} first={sp.cursor && !prev ? qs({}) : null} />
      </Card>

      {canEdit ? (
        <>
          <Card title="Add a contact" sub="If the email is already here, missing details and tags are filled in. An unsubscribe, bounce or erasure is never undone.">
            <form action={addContactAction} className="form-grid">
              {hidden}
              <label className="field"><span>Email</span><input className="input" name="email" type="email" required maxLength={320} placeholder="sam@company.co.uk" /></label>
              <label className="field"><span>First name</span><input className="input" name="first_name" maxLength={100} /></label>
              <label className="field"><span>Last name</span><input className="input" name="last_name" maxLength={100} /></label>
              <label className="field"><span>Company</span><input className="input" name="company" maxLength={200} /></label>
              <BasisFields prefix="one" />
              <label className="field"><span>Where they came from</span><input className="input" name="source" maxLength={100} placeholder="Event, referral, website…" /></label>
              <label className="field"><span>Tags</span><input className="input" name="tags" maxLength={400} placeholder="prospects, london" />
                <small>Comma-separated. Letters, numbers and dashes; up to 10.</small></label>
              <label className="field"><span>Time zone (optional)</span><input className="input" name="timezone" maxLength={64} placeholder="America/New_York" />
                <small>For campaign send windows. Empty = the business time zone.</small></label>
              <div className="field" style={{ justifyContent: 'flex-end' }}><button className="btn primary" type="submit"><Icon n="plus" s={14} />Add contact</button></div>
            </form>
          </Card>

          <Card title="Import a CSV file" sub="Any size: large files are read in a stream and saved in batches of 1,000 rows, with progress. The first row names the columns: email (required), first name, last name, company, tags, timezone (IANA, e.g. Europe/Paris).">
            <ImportForm biz={biz}>
              <label className="field wide"><span>CSV file</span><input className="input" name="file" type="file" accept=".csv,text/csv" required /></label>
              <BasisFields prefix="csv" />
              <label className="field"><span>Where the list came from</span><input className="input" name="source" maxLength={100} placeholder="Trade show 2026" />
                <small>Recorded against every contact as evidence for GDPR.</small></label>
              <label className="field"><span>Tag everyone in this file</span><input className="input" name="tag" maxLength={200} placeholder="tradeshow-2026" />
                <small>Campaigns pick their audience by tag.</small></label>
            </ImportForm>
            <p className="faint" style={{ fontSize: 12, marginTop: 12 }}>Repeated and invalid addresses are skipped, and you can download a report of every skipped row. People who unsubscribed, bounced or asked to be erased stay that way, and suppressed addresses are never emailed.</p>
          </Card>
        </>
      ) : (
        <p className="faint" style={{ fontSize: 12 }}>Your role can view contacts but not add or import them.</p>
      )}
    </div>
  );
}
