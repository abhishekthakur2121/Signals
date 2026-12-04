import { rowsOf, withTenant } from '@signal/db';
import { sql } from 'drizzle-orm';
import Link from 'next/link';
import { BizDot, Card, Empty, Icon } from '@/components/ui';
import { audit } from '@/lib/audit';
import { can } from '@/lib/auth/permissions';
import { clientIp } from '@/lib/auth/request';
import { db } from '@/lib/db';
import { findContact, type ContactSummary } from '@/lib/privacy';
import { loadDataScope } from '@/lib/scope';
import { eraseContactAction, objectAction } from './actions';

const fmtDate = (s: string | null) => (s ? new Date(s).toLocaleDateString('en-GB', { dateStyle: 'medium', timeZone: 'Europe/London' }) : '—');
const BASIS: Record<string, string> = {
  consent: 'Consent', legitimate_interests: 'Legitimate interests', contract: 'Contract', soft_opt_in: 'Soft opt-in (PECR)',
};
const DONE: Record<string, string> = {
  erased: 'Personal data erased. The address is kept only as a one-way hash on the suppression list so the person is never emailed again.',
  objection: 'Objection recorded. The person is suppressed from all marketing by this business, effective immediately.',
};
const ERR: Record<string, string> = {
  confirm: 'Not erased: the email typed to confirm did not match.',
  forbidden: 'You need the Owner or Admin role for this business to handle privacy requests.',
};

export default async function PrivacyPage({ params, searchParams }: {
  params: Promise<{ biz: string }>;
  searchParams: Promise<{ email?: string; done?: string; error?: string }>;
}) {
  const { biz } = await params;
  const sp = await searchParams;
  const s = await loadDataScope(biz);
  if (!s) return null;

  const head = (
    <div className="ph"><div>
      <div className="crumb">{s.scope.kind === 'org' ? <><BizDot color={s.scope.org.color} />{s.scope.org.name}</> : 'Group'}<Icon n="chevR" s={12} />Privacy requests</div>
      <h1>Privacy requests</h1>
    </div></div>
  );

  if (s.scope.kind !== 'org') {
    return (
      <div className="page">{head}
        <Card title="Choose a business" sub="Each business is a separate data controller, so requests are handled per business.">
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
            {s.scope.businesses.map((b) => <Link key={b.id} className="btn" href={`/b/${b.slug}/privacy`}><BizDot color={b.color} />{b.name}</Link>)}
          </div>
        </Card>
      </div>
    );
  }

  const org = s.scope.org;
  if (!can(s.actor, org.id, 'manage')) {
    return <div className="page">{head}<div className="card"><Empty icon="lock" title="Owner or Admin role needed" body={`Privacy requests for ${org.name} are handled by its owners and admins.`} /></div></div>;
  }

  const email = (sp.email ?? '').trim().slice(0, 320);
  const ip = await clientIp();
  const { contact, retention } = await withTenant(db(), s.ctx, async (tx) => {
    const [r] = rowsOf<{ months: number; days: number }>(await tx.execute(sql`
      SELECT retention_months AS months, network_data_retention_days AS days FROM organizations WHERE id = ${org.id}`));
    let c: ContactSummary | null = null;
    if (email) {
      c = await findContact(tx, org.id, email);
      await audit(tx, { groupId: s.actor.groupId, organizationId: org.id, actorUserId: s.actor.userId,
        action: 'privacy.lookup', entityType: 'contact', entityId: c?.id, metadata: { found: !!c }, ip });
    }
    return { contact: c, retention: r };
  });

  return (
    <div className="page">
      {head}
      {sp.done && DONE[sp.done] && <div className="banner ok"><Icon n="check" s={14} /><span>{DONE[sp.done]}</span></div>}
      {sp.error && ERR[sp.error] && <div className="banner warn"><Icon n="alert" s={14} /><span>{ERR[sp.error]}</span></div>}

      <Card title="Find a person" sub={`Search ${org.name}'s contacts by email address. Every search is recorded in the audit log.`}>
        <form method="get" style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <input className="input" type="email" name="email" required defaultValue={email} placeholder="name@company.com" aria-label="Email address" style={{ flex: '1 1 260px' }} />
          <button type="submit" className="btn primary"><Icon n="search" s={14} />Find</button>
        </form>
      </Card>

      {email && !contact && (
        <div className="card"><Empty icon="search" title="No contact with that email" body={`${org.name} holds no contact record for this address. If this was an access request, you can reply that no personal data is held (check other systems such as your CRM too).`} /></div>
      )}

      {contact && (
        <Card title={contact.status === 'erased' ? 'Erased contact' : `${[contact.firstName, contact.lastName].filter(Boolean).join(' ') || contact.email}`}
          sub={contact.status === 'erased' ? 'Personal data was removed. Only anonymous counts remain.' : contact.email}>
          <dl className="kv">
            <dt>Status</dt><dd style={{ textTransform: 'capitalize' }}>{contact.status}{contact.suppressed && <span className="tag" style={{ marginLeft: 6 }}>on suppression list</span>}</dd>
            <dt>Company</dt><dd>{contact.company ?? '—'}</dd>
            <dt>Recipient type (PECR)</dt><dd style={{ textTransform: 'capitalize' }}>{contact.recipientType}</dd>
            <dt>Lawful basis</dt><dd>{contact.lawfulBasis ? BASIS[contact.lawfulBasis] ?? contact.lawfulBasis : <span style={{ color: 'var(--unc)' }}>Not recorded: cannot be emailed</span>}</dd>
            <dt>Source</dt><dd>{contact.source ?? '—'}{contact.collectedAt && <span className="faint"> · collected {fmtDate(contact.collectedAt)}</span>}</dd>
            <dt>Privacy notice shown</dt><dd>{contact.privacyNoticeVersion ?? '—'}</dd>
            <dt>Emails sent</dt><dd className="num">{contact.messages}</dd>
            <dt>Tracked opens and clicks</dt><dd className="num">{contact.events}</dd>
          </dl>

          {contact.status !== 'erased' && (
            <div className="privacy-actions">
              <div className="privacy-act">
                <div><b>Right of access</b><div className="faint">Download everything held about this person, including how each click was classified. Respond within one month.</div></div>
                <a className="btn" href={`/api/privacy/export?biz=${encodeURIComponent(biz)}&contact=${contact.id}`} download><Icon n="download" s={14} />Download data (JSON)</a>
              </div>
              <div className="privacy-act">
                <div><b>Objection to marketing</b><div className="faint">Stops all marketing email from {org.name} at once. Queued emails are blocked. Data is kept.</div></div>
                <form action={objectAction}>
                  <input type="hidden" name="biz" value={biz} /><input type="hidden" name="contact" value={contact.id} /><input type="hidden" name="email" value={email} />
                  <button type="submit" className="btn" disabled={contact.suppressed}>{contact.suppressed ? 'Already suppressed' : 'Record objection'}</button>
                </form>
              </div>
              <div className="privacy-act danger">
                <div><b>Erasure</b><div className="faint">Removes name, email, company, consent records, IP addresses and browser details. Keeps a one-way hash on the suppression list so they are never emailed again. Cannot be undone.</div></div>
                <form action={eraseContactAction} style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  <input type="hidden" name="biz" value={biz} /><input type="hidden" name="contact" value={contact.id} />
                  <input className="input" name="confirm" required placeholder="Type the email to confirm" aria-label="Type the email address to confirm erasure" autoComplete="off" style={{ flex: '1 1 220px' }} />
                  <button type="submit" className="btn danger">Erase permanently</button>
                </form>
              </div>
            </div>
          )}
        </Card>
      )}

      <Card title="How this business handles personal data" sub="Applied automatically">
        <dl className="kv">
          <dt>IP address and browser details</dt><dd>Deleted after <b>{retention?.days ?? 90} days</b>. They are only needed to tell people from bots.</dd>
          <dt>Engagement history</dt><dd>Kept up to {retention?.months ?? 24} months for campaign reporting.</dd>
          <dt>Open tracking</dt><dd>Off by default (opens are unreliable and need a lawful basis under PECR).</dd>
          <dt>Unsubscribe and objection</dt><dd>Applied instantly and enforced by the pre-send check. No workflow can override it.</dd>
          <dt>Erasure</dt><dd>Keeps only a one-way hash on the suppression list, as the ICO allows, so the person is never re-contacted.</dd>
        </dl>
      </Card>
    </div>
  );
}
