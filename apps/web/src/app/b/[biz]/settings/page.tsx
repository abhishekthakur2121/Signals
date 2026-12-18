import Link from 'next/link';
import { Card, Icon } from '@/components/ui';
import { can } from '@/lib/auth/permissions';
import { isOwnerLike, ORG_ROLES, ROLE_INFO, TEAM_PROBLEMS } from '@/lib/auth/team-rules';
import { ago, FORBIDDEN, fmtWhen } from '@/lib/org';
import { loadDataScope } from '@/lib/scope';
import { teamOverview } from '@/lib/team';
import { changeRoleAction, inviteUserAction, revokeInviteAction, setMemberActiveAction } from './actions';
import { ChooseBusiness, NeedsManage, Notice, SettingsHeader } from './tabs';

const DONE: Record<string, string> = {
  invited: 'Invitation sent. It works once and expires in 72 hours. In test mode it appears in the Test inbox.',
  revoked: 'Invitation withdrawn. The link no longer works.',
  role: 'Role changed. It applies from their next page load.',
  deactivated: 'Access switched off for this business, and every session they had was signed out.',
  reactivated: 'Access switched back on.',
};
const ERR: Record<string, string> = {
  ...TEAM_PROBLEMS,
  invite: 'Enter a valid email address and choose a role.',
  unavailable: 'That address cannot be invited. Ask a group admin.',
  group_user: 'That person is a group user and can already open every business.',
  already_member: 'That person already has access to this business. Change their role below instead.',
  deactivated: 'That person was deactivated here. Switch their access back on below instead of inviting them.',
  not_found: 'That person is not a member of this business.',
  forbidden: FORBIDDEN,
};
const cap = (s: string) => s[0]!.toUpperCase() + s.slice(1);

export default async function UsersPage({ params, searchParams }: { params: Promise<{ biz: string }>; searchParams: Promise<{ done?: string; error?: string }> }) {
  const { biz } = await params;
  const sp = await searchParams;
  const s = await loadDataScope(biz);
  if (!s) return null;
  if (s.scope.kind !== 'org') return <ChooseBusiness businesses={s.scope.businesses} path="settings" />;
  const org = s.scope.org;
  const header = <SettingsHeader biz={biz} org={org} tab="" title="Users and roles" />;
  if (!can(s.actor, org.id, 'manage')) {
    return <div className="page">{header}<NeedsManage>Your own two-factor login is under <Link href={`/b/${biz}/settings/security`}>Security</Link>.</NeedsManage></div>;
  }
  const ownerLike = isOwnerLike(s.actor, org.id);
  const t = await teamOverview(s.ctx, org.id, s.actor.groupId);
  const hidden = <input type="hidden" name="biz" value={biz} />;
  const roles = ORG_ROLES.filter((r) => r !== 'owner' || ownerLike);
  const activeOwners = t.members.filter((m) => m.role === 'owner' && m.active).length;
  const pending = t.invites.filter((i) => i.state === 'pending');

  return (
    <div className="page">
      {header}
      <Notice done={sp.done} error={sp.error} doneText={DONE} errorText={ERR} />
      {t.requireMfa && <div className="banner info"><Icon n="shield" s={14} /><span>Two-factor login is required for everyone in {org.name}. People without it are asked to set it up when they next sign in.</span></div>}

      <Card pad={false} title={`${t.members.filter((m) => m.active).length} people can open ${org.name}`}
        sub={activeOwners === 0 ? 'No owner yet. Group admins can manage this business; consider making someone its owner.' : undefined}>
        <div className="scroll-x"><table className="t">
          <thead><tr><th>Person</th><th>Role</th><th>Two-factor</th><th>Last sign-in</th><th /></tr></thead>
          <tbody>
            {t.members.map((m) => {
              const self = m.userId === s.actor.userId;
              const lockedOwner = m.role === 'owner' && !ownerLike;
              return (
                <tr key={m.userId} style={m.active ? undefined : { opacity: 0.6 }}>
                  <td><div style={{ fontWeight: 500 }}>{m.name}{self && <span className="tag" style={{ marginLeft: 6 }}>you</span>}
                    {!m.active && <span className="pill warn" style={{ marginLeft: 6 }}>deactivated</span>}
                    {m.accountDisabled && <span className="pill fail" style={{ marginLeft: 6 }}>account disabled</span>}</div>
                    <div className="faint" style={{ fontSize: 11.5 }}>{m.email}</div></td>
                  <td>
                    {lockedOwner || !m.active ? <span title={ROLE_INFO[m.role]}>{cap(m.role)}</span> : (
                      <form action={changeRoleAction} style={{ display: 'flex', gap: 6 }}>
                        {hidden}<input type="hidden" name="user" value={m.userId} />
                        <select className="input" name="role" defaultValue={m.role} aria-label={`Role for ${m.name}`}>
                          {(m.role === 'owner' ? ORG_ROLES : roles).map((r) => <option key={r} value={r}>{cap(r)}</option>)}
                        </select>
                        <button className="btn" type="submit">Save</button>
                      </form>
                    )}
                  </td>
                  <td>{m.mfa ? <span className="pill ok">On</span> : <span className={`pill ${t.requireMfa ? 'warn' : ''}`}>Off</span>}</td>
                  <td className="faint" title={fmtWhen(m.lastLogin)}>{m.lastLogin ? ago(m.lastLogin) : 'Never'}</td>
                  <td className="r">
                    {!self && !lockedOwner && (
                      <form action={setMemberActiveAction}>
                        {hidden}<input type="hidden" name="user" value={m.userId} /><input type="hidden" name="active" value={m.active ? '0' : '1'} />
                        <button className="btn" type="submit">{m.active ? 'Deactivate' : 'Reactivate'}</button>
                      </form>
                    )}
                  </td>
                </tr>
              );
            })}
            {t.members.length === 0 && <tr><td colSpan={5} className="faint">Nobody has been added to this business yet.</td></tr>}
          </tbody>
        </table></div>
      </Card>

      <Card title="Invite someone" sub="They get an email with a one-time link (valid 72 hours) to choose their name and password.">
        <form action={inviteUserAction} className="form-grid">
          {hidden}
          <label className="field"><span>Email</span><input className="input" name="email" type="email" required maxLength={320} placeholder="priya@yourcompany.com" /></label>
          <label className="field"><span>Role</span>
            <select className="input" name="role" defaultValue="member">
              {roles.map((r) => <option key={r} value={r}>{cap(r)}: {ROLE_INFO[r]}</option>)}
            </select></label>
          <div className="field" style={{ justifyContent: 'flex-end' }}><button className="btn primary" type="submit"><Icon n="plus" s={14} />Send invitation</button></div>
        </form>
        {t.invites.length > 0 && (
          <table className="t" style={{ marginTop: 14 }}>
            <thead><tr><th>Invited</th><th>Role</th><th>Status</th><th>Sent</th><th /></tr></thead>
            <tbody>{t.invites.map((i) => (
              <tr key={i.id}>
                <td>{i.email}{i.invitedBy && <div className="faint" style={{ fontSize: 11.5 }}>by {i.invitedBy}</div>}</td>
                <td>{cap(i.role)}</td>
                <td><span className={`pill ${i.state === 'accepted' ? 'ok' : i.state === 'pending' ? '' : 'warn'}`}>{cap(i.state)}</span>
                  {i.state === 'pending' && <span className="faint" style={{ fontSize: 11.5, marginLeft: 6 }}>until {fmtWhen(i.expiresAt)}</span>}</td>
                <td className="faint">{ago(i.createdAt)}</td>
                <td className="r">{i.state === 'pending' && (i.role !== 'owner' || ownerLike) && (
                  <form action={revokeInviteAction}>{hidden}<input type="hidden" name="invite" value={i.id} /><button className="btn" type="submit">Withdraw</button></form>
                )}</td>
              </tr>
            ))}</tbody>
          </table>
        )}
        {pending.length > 0 && <p className="faint" style={{ fontSize: 12, marginTop: 10 }}>Sending a new invitation to the same address replaces the old link.</p>}
      </Card>

      {t.groupUsers.length > 0 && (
        <Card title="Group users" sub="Group admins and analysts can open every business in the group. They are managed at group level.">
          <table className="t">
            <thead><tr><th>Person</th><th>Group role</th><th>Two-factor</th><th>Last sign-in</th></tr></thead>
            <tbody>{t.groupUsers.map((g) => (
              <tr key={g.userId}>
                <td><div style={{ fontWeight: 500 }}>{g.name}</div><div className="faint" style={{ fontSize: 11.5 }}>{g.email}</div></td>
                <td>{g.groupRole === 'group_admin' ? 'Group admin' : 'Group analyst'}</td>
                <td>{g.mfa ? <span className="pill ok">On</span> : <span className="pill">Off</span>}</td>
                <td className="faint">{g.lastLogin ? ago(g.lastLogin) : 'Never'}</td>
              </tr>
            ))}</tbody>
          </table>
        </Card>
      )}
      <p className="faint" style={{ fontSize: 12 }}>Every change on this page is recorded in the <Link href={`/b/${biz}/audit`}>audit log</Link>. A business always keeps at least one active owner once it has one.</p>
    </div>
  );
}
