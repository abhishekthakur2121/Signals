import Link from 'next/link';
import {
  BRAND_SWATCHES, countries, currencies, EMPLOYEE_RANGES, INDUSTRIES, timeZones,
} from '@signal/db';
import { BizMark, Card, Empty, Icon } from '@/components/ui';
import { canArchiveBusiness, canEditBusiness } from '@/lib/auth/permissions';
import { ROLE_INFO } from '@/lib/auth/team-rules';
import { roleName, worstDns } from '@/lib/business-health';
import { loadBusinessRecord } from '@/lib/businesses';
import { ago, fmtWhen } from '@/lib/org';
import { loadDataScope } from '@/lib/scope';
import { removeLogoAction, unarchiveAction } from '../actions';
import { ArchiveForm, ComplianceForm, LogoForm, ProfileForm, type Lists } from '../forms';
import { DnsPill } from '../parts';

export const metadata = { title: 'Business profile · Signal' };

const TABS = [
  { key: 'profile', label: 'Profile' },
  { key: 'compliance', label: 'Compliance' },
  { key: 'team', label: 'Team' },
  { key: 'sending', label: 'Sending' },
  { key: 'danger', label: 'Danger zone' },
] as const;
type Tab = (typeof TABS)[number]['key'];

const DONE: Record<string, string> = {
  slug: 'Web address changed. Links that use the old address redirect here.',
  logo_removed: 'Logo removed. Initials are shown instead.',
  archived: 'Business archived. It has stopped sending and is hidden from the business switcher. All data is kept.',
  unarchived: 'Business unarchived. It can send again; paused campaigns stay paused until you resume them.',
};

export default async function BusinessSettings({ params, searchParams }: {
  params: Promise<{ biz: string }>; searchParams: Promise<{ tab?: string; done?: string; error?: string }>;
}) {
  const { biz } = await params;
  const sp = await searchParams;
  const s = await loadDataScope(biz);
  if (!s) return null;
  const { actor, scope } = s;

  if (scope.kind === 'group') {
    // Group admins also reach archived businesses from here.
    const list = actor.directory.filter((b) => actor.orgIds.includes(b.id) && (!b.archived || actor.groupRole === 'group_admin'));
    return (
      <div className="page">
        <div className="ph"><div><div className="crumb"><Link href="/b/all/businesses">Businesses</Link></div><h1>Business profiles</h1></div></div>
        <Card title="Choose a business" sub="Profiles and settings are kept per business.">
          <div className="filters">
            {list.map((b) => (
              <Link key={b.id} className="btn" href={`/b/${b.slug}/businesses/settings`}>
                <BizMark b={{ ...b, logo: b.logoVersion ? `/api/businesses/${b.id}/logo?v=${b.logoVersion}` : null }} s={18} />{b.name}
                {b.archived && <span className="tag">archived</span>}
              </Link>
            ))}
          </div>
        </Card>
      </div>
    );
  }

  const org = scope.org;
  const rec = await loadBusinessRecord(s.ctx, org.id, actor.groupId);
  if (!rec) return null;
  const tab: Tab = (TABS.find((t) => t.key === sp.tab)?.key ?? 'profile');
  const editable = canEditBusiness(actor, org.id);
  const archivable = canArchiveBusiness(actor, org.id);
  const p = rec.profile;
  const lists: Lists = {
    industries: INDUSTRIES, employeeRanges: EMPLOYEE_RANGES, currencies: currencies(), countries: countries(), timeZones: timeZones(), swatches: BRAND_SWATCHES,
  };
  const str = (x: string | number | null | undefined) => (x == null ? '' : String(x));

  return (
    <div className="page">
      <div className="ph">
        <div style={{ display: 'flex', gap: 12, alignItems: 'center', minWidth: 0 }}>
          <BizMark b={{ name: rec.name, color: rec.color, initials: p.initials, logo: rec.logo }} s={40} />
          <div style={{ minWidth: 0 }}>
            <div className="crumb"><Link href={`/b/${biz}/businesses`}>{rec.name}</Link><Icon n="chevR" s={12} />Profile and settings</div>
            <h1 className="ell">{TABS.find((t) => t.key === tab)!.label}</h1>
          </div>
        </div>
        {rec.archivedAt && <span className="health archived" style={{ marginLeft: 'auto' }}>Archived</span>}
      </div>
      <div className="filters tabs-scroll" role="tablist" aria-label="Business settings sections">
        {TABS.map((t) => (
          <Link key={t.key} role="tab" aria-selected={tab === t.key} className={`chip${tab === t.key ? ' on' : ''}${t.key === 'danger' ? ' danger-chip' : ''}`}
            href={`/b/${biz}/businesses/settings?tab=${t.key}`}>{t.label}</Link>
        ))}
      </div>
      {sp.done && DONE[sp.done] && <div className="banner ok" role="status"><Icon n="check" s={14} /><span>{DONE[sp.done]}</span></div>}
      {sp.error === 'forbidden' && <div className="banner warn" role="alert"><Icon n="alert" s={14} /><span>Your role does not allow that.</span></div>}
      {!editable && tab !== 'danger' && (
        <div className="banner info"><Icon n="lock" s={14} /><span>Read only. Owners and admins of {rec.name}, and group admins, can change these settings.</span></div>
      )}

      {tab === 'profile' && (
        <>
          <Card title="Logo" sub="Shown in the business switcher and on Businesses.">
            {editable
              ? <LogoForm biz={biz} name={rec.name} color={rec.color} initials={p.initials} logo={rec.logo} removeAction={removeLogoAction} />
              : <BizMark b={{ name: rec.name, color: rec.color, initials: p.initials, logo: rec.logo }} s={56} />}
          </Card>
          <ProfileForm biz={biz} logo={rec.logo} lists={lists} readOnly={!editable} initial={{
            name: rec.name, slug: rec.slug, color: rec.color, timezone: rec.timezone, initials: str(p.initials), website: str(p.website),
            industry: str(p.industry), description: str(p.description), employeeRange: str(p.employeeRange), foundedYear: str(p.foundedYear),
            phone: str(p.phone), linkedinUrl: str(p.linkedinUrl), currency: p.currency, country: p.country, legalName: str(p.legalName),
            companyNumber: str(p.companyNumber), addressLine1: str(p.addressLine1), addressLine2: str(p.addressLine2), city: str(p.city),
            region: str(p.region), postalCode: str(p.postalCode), senderName: str(p.senderName), replyTo: str(p.replyTo), signature: str(p.signature),
          }} />
          {p.updatedAt && <p className="faint" style={{ fontSize: 12, margin: 0 }}>Last changed {ago(p.updatedAt)}{p.updatedBy ? ` by ${p.updatedBy}` : ''}.</p>}
        </>
      )}

      {tab === 'compliance' && (
        <>
          <ComplianceForm biz={biz} readOnly={!editable} initial={{
            openTracking: rec.openTracking, clickTracking: rec.clickTracking,
            retentionMonths: String(rec.retentionMonths), networkDataRetentionDays: String(rec.networkDataRetentionDays),
          }} />
          <Card title="Other compliance settings" sub="Kept where they are managed day to day." pad={false}>
            <div className="setting-list">
              <div className="setting"><div><b>Two-factor login</b><p>{rec.requireMfa ? 'Required for everyone in this business.' : 'Optional for members of this business.'}</p></div>
                <Link className="btn" href={`/b/${biz}/settings/security`}>Security</Link></div>
              <div className="setting"><div><b>Auto-pause on bounces, complaints and unsubscribes</b><p>{rec.autoPause ? 'On: sending pauses itself when a safety limit is crossed.' : 'Off: sending will not pause itself. Not recommended.'}</p></div>
                <Link className="btn" href={`/b/${biz}/deliverability`}>Deliverability</Link></div>
              <div className="setting"><div><b>Unsubscribes, objections and hard bounces stop all email</b><p>Always on. Required by law, so it cannot be switched off.</p></div>
                <span className="pill ok"><Icon n="lock" s={11} />Always on</span></div>
              <div className="setting"><div><b>Lead scoring thresholds</b><p>A contact becomes a lead at {rec.leadThreshold} points and is hot at {rec.hotThreshold}.</p></div>
                <Link className="btn" href={`/b/${biz}/leads/setup`}>Lead setup</Link></div>
              <div className="setting"><div><b>Privacy requests</b><p>Access requests, objections and erasure under UK GDPR.</p></div>
                <Link className="btn" href={`/b/${biz}/privacy`}>Privacy</Link></div>
            </div>
          </Card>
        </>
      )}

      {tab === 'team' && (
        <>
          <Card title={`${rec.team.filter((t) => t.active).length} people can open ${rec.name}`} sub="Invite people, change roles and switch access off in Settings → Users."
            right={<Link className="btn primary" href={`/b/${biz}/settings`}><Icon n="contacts" s={14} />Manage users</Link>} pad={false}>
            <div className="scroll-x"><table className="t">
              <thead><tr><th>Person</th><th>Role</th><th>What they can do</th></tr></thead>
              <tbody>
                {rec.team.map((t) => (
                  <tr key={t.userId} style={t.active ? undefined : { opacity: 0.55 }}>
                    <td><div style={{ fontWeight: 500 }}>{t.name}{t.userId === actor.userId && <span className="tag" style={{ marginLeft: 6 }}>you</span>}</div><div className="faint" style={{ fontSize: 11.5 }}>{t.email}</div></td>
                    <td>{t.active ? roleName(t.role) : <span className="pill warn">Deactivated</span>}</td>
                    <td className="faint" style={{ whiteSpace: 'normal' }}>{ROLE_INFO[t.role]}</td>
                  </tr>
                ))}
                {rec.team.length === 0 && <tr><td colSpan={3} className="faint">Nobody has been added to this business yet.</td></tr>}
              </tbody>
            </table></div>
          </Card>
          {rec.groupUsers.length > 0 && (
            <Card title="Group users" sub="Group admins and analysts can open every business in the group." pad={false}>
              <div className="assoc">
                {rec.groupUsers.map((g) => (
                  <div key={g.userId} className="assoc-i">
                    <span className="avatar">{g.name.split(/\s+/).map((x) => x[0]).join('').slice(0, 2).toUpperCase()}</span>
                    <div style={{ minWidth: 0 }}><div className="ell" style={{ fontWeight: 500 }}>{g.name}</div><div className="faint ell" style={{ fontSize: 11 }}>{g.email}</div></div>
                    <span className="tag" style={{ marginLeft: 'auto' }}>{g.groupRole === 'group_admin' ? 'Group admin' : 'Group analyst'}</span>
                  </div>
                ))}
              </div>
            </Card>
          )}
        </>
      )}

      {tab === 'sending' && (
        <div className="split2">
          <Card title="Sending domains" sub="SPF, DKIM, DMARC and MX checks" right={<Link className="btn" href={`/b/${biz}/deliverability`}>DNS checks</Link>} pad={false}>
            {rec.domains.length === 0 ? <Empty icon="domain" title="No sending domain" body="Add the domain your mailboxes send from, then run the DNS check." action={<Link className="btn primary" href={`/b/${biz}/domains`}>Add domain</Link>} /> : (
              <div className="assoc">
                {rec.domains.map((d) => (
                  <div key={d.id} className="assoc-i">
                    <Icon n="domain" s={14} />
                    <div style={{ minWidth: 0 }}><div className="mono ell">{d.domain}</div><div className="faint" style={{ fontSize: 11 }}>
                      SPF {d.spf} · DKIM {d.dkim} · DMARC {d.dmarc} · MX {d.mx}{d.checkedAt ? ` · checked ${ago(d.checkedAt)}` : ' · never checked'}</div></div>
                    <span style={{ marginLeft: 'auto' }}><DnsPill dns={worstDns(d.checkedAt ? [d.spf, d.dkim, d.dmarc, d.mx] : ['unknown'])} /></span>
                  </div>
                ))}
              </div>
            )}
          </Card>
          <Card title="Mailboxes" sub="Daily limits and warm-up" right={<Link className="btn" href={`/b/${biz}/domains`}>Mailboxes</Link>} pad={false}>
            {rec.mailboxes.length === 0 ? <Empty icon="inbox" title="No mailbox connected" body="Connect the address your emails come from." action={<Link className="btn primary" href={`/b/${biz}/domains`}>Connect mailbox</Link>} /> : (
              <div className="assoc">
                {rec.mailboxes.map((m) => (
                  <div key={m.id} className="assoc-i">
                    <Icon n="inbox" s={14} />
                    <div style={{ minWidth: 0 }}><div className="ell">{m.address}</div>
                      <div className="faint" style={{ fontSize: 11 }}>{m.displayName} · {m.provider} · today {m.limitToday} of {m.dailyLimit}{m.warming ? ' · warming up' : ''}{m.pausedReason ? ` · ${m.pausedReason}` : ''}</div></div>
                    <span style={{ marginLeft: 'auto' }} className={`pill ${m.status === 'active' ? 'ok' : m.status === 'paused' ? 'warn' : 'fail'}`}>{roleName(m.status)}</span>
                  </div>
                ))}
              </div>
            )}
          </Card>
          <Card title="Defaults for new email" pad={true}>
            <dl className="kv">
              <dt>Sender name</dt><dd>{p.senderName ?? '—'}</dd>
              <dt>Reply-to</dt><dd>{p.replyTo ?? '—'}</dd>
              <dt>Footer address</dt><dd>{p.legalName && p.addressLine1 ? `${p.legalName}, ${p.addressLine1}, ${p.city ?? ''} ${p.postalCode ?? ''}` : <span className="pill warn">Not set</span>}</dd>
              <dt>Time zone</dt><dd>{rec.timezone}</dd>
              <dt>Auto-pause</dt><dd>{rec.autoPause ? 'On' : 'Off'}</dd>
            </dl>
            <div className="form-actions"><Link className="btn" href={`/b/${biz}/businesses/settings?tab=profile`}>Edit defaults</Link></div>
          </Card>
        </div>
      )}

      {tab === 'danger' && (
        <Card title={rec.archivedAt ? 'This business is archived' : 'Archive this business'}
          sub="Businesses are never deleted: archiving keeps every contact, campaign, report and audit entry.">
          {rec.archivedAt ? (
            <div className="stack" style={{ gap: 10 }}>
              <p style={{ margin: 0 }}>Archived {fmtWhen(rec.archivedAt)}{rec.archivedBy ? ` by ${rec.archivedBy}` : ''}. Nothing is sent and it is hidden from the business switcher.</p>
              {archivable ? (
                <form action={unarchiveAction}><input type="hidden" name="biz" value={biz} />
                  <button className="btn primary" type="submit"><Icon n="history" s={14} />Unarchive {rec.name}</button></form>
              ) : <p className="faint" style={{ margin: 0 }}>Only an owner of this business or a group admin can unarchive it.</p>}
            </div>
          ) : archivable ? (
            <div className="stack" style={{ gap: 12 }}>
              <ul className="steps">
                <li><b>Sending stops at once.</b> Live campaigns are paused (you can resume them after unarchiving), waiting follow-ups are cancelled and queued alerts are held.</li>
                <li><b>It leaves the business switcher</b> and the group dashboards. Group admins still see it here, marked archived.</li>
                <li><b>Nothing is deleted.</b> Data stays under its retention settings, and the audit log records who archived it.</li>
              </ul>
              <ArchiveForm biz={biz} slug={rec.slug} name={rec.name} />
            </div>
          ) : (
            <p className="faint" style={{ margin: 0 }}>Only an owner of this business or a group admin can archive it.</p>
          )}
        </Card>
      )}
    </div>
  );
}
