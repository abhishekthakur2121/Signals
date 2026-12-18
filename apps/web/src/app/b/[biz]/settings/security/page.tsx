import Link from 'next/link';
import { Card, Icon } from '@/components/ui';
import { can } from '@/lib/auth/permissions';
import { FORBIDDEN } from '@/lib/org';
import { loadDataScope } from '@/lib/scope';
import { teamOverview } from '@/lib/team';
import { setRequireMfaAction } from '../actions';
import { ChooseBusiness, Notice, SettingsHeader } from '../tabs';

const DONE: Record<string, string> = {
  required: 'Two-factor login is now required. Members without it must set it up before they can continue.',
  optional: 'Two-factor login is now optional for this business.',
};
const ERR: Record<string, string> = {
  self_mfa: 'Turn on two-factor login for your own account first, so you are not locked out.',
  forbidden: FORBIDDEN,
};

export default async function SecuritySettingsPage({ params, searchParams }: { params: Promise<{ biz: string }>; searchParams: Promise<{ done?: string; error?: string }> }) {
  const { biz } = await params;
  const sp = await searchParams;
  const s = await loadDataScope(biz);
  if (!s) return null;
  if (s.scope.kind !== 'org') return <ChooseBusiness businesses={s.scope.businesses} path="settings/security" />;
  const org = s.scope.org;
  const manage = can(s.actor, org.id, 'manage');
  const t = manage ? await teamOverview(s.ctx, org.id, s.actor.groupId) : null;
  const without = t ? t.members.filter((m) => m.active && !m.mfa) : [];
  const hidden = <input type="hidden" name="biz" value={biz} />;

  return (
    <div className="page">
      <SettingsHeader biz={biz} org={org} tab="security" title="Security" />
      <Notice done={sp.done} error={sp.error} doneText={DONE} errorText={ERR} />

      <Card title="Your two-factor login" sub="A code from an authenticator app after your password. Recommended for everyone.">
        <div style={{ display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap' }}>
          {s.actor.mfaEnabled
            ? <span className="pill ok"><Icon n="shield" s={12} /> On</span>
            : <span className="pill warn">Off</span>}
          <Link className="btn" href="/account/security">{s.actor.mfaEnabled ? 'Manage two-factor login and recovery codes' : 'Set up two-factor login'}</Link>
        </div>
      </Card>

      {manage && t && (
        <Card title={`Require two-factor login for ${org.name}`}
          sub="When on, everyone who can open this business (including group users) must use two-factor login. People without it are sent to set it up before they can do anything else.">
          <div style={{ display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap' }}>
            <span className={`pill ${t.requireMfa ? 'ok' : ''}`}>{t.requireMfa ? 'Required' : 'Optional'}</span>
            <form action={setRequireMfaAction}>
              {hidden}<input type="hidden" name="require" value={t.requireMfa ? '0' : '1'} />
              <button className={`btn${t.requireMfa ? '' : ' primary'}`} type="submit">{t.requireMfa ? 'Make optional' : 'Require two-factor login'}</button>
            </form>
          </div>
          {without.length > 0 && (
            <p className="faint" style={{ fontSize: 12, marginTop: 12 }}>
              Not using it yet ({without.length}): {without.slice(0, 12).map((m) => m.name).join(', ')}{without.length > 12 ? '…' : ''}.
            </p>
          )}
        </Card>
      )}

      <Card title="Sign-in protection (always on)">
        <ul style={{ margin: 0, paddingLeft: 18, fontSize: 12.5, lineHeight: 1.7 }}>
          <li>Passwords are stored with argon2id; at least 12 characters.</li>
          <li>An account locks for 15 minutes after 5 wrong passwords or codes.</li>
          <li>Sessions end after 12 hours, or 2 hours without use. Deactivating someone signs them out everywhere.</li>
          <li>Two-factor secrets are encrypted (AES-256-GCM); recovery codes are stored only as hashes and work once.</li>
          <li>Sign-ins, failed attempts and every settings change are in the <Link href={`/b/${biz}/audit`}>audit log</Link>.</li>
        </ul>
      </Card>
    </div>
  );
}
