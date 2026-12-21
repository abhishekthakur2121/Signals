import { findOpenInvite } from '@/lib/invites';
import { fmtWhen } from '@/lib/org';
import { AcceptForm } from './form';

export const metadata = { title: 'Invitation · Signal' };

export default async function InvitePage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const inv = await findOpenInvite(token);
  return (
    <div className="login-wrap">
      <div className="login">
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 6 }}>
          <div className="logo"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" aria-hidden="true"><path d="M2 12h4l3-7 6 14 3-7h4" /></svg></div>
          <div style={{ lineHeight: 1.15 }}><div style={{ fontWeight: 600 }}>Signal</div><div className="faint" style={{ fontSize: 11 }}>Gempro / AiVACO group</div></div>
        </div>
        <div className="card" style={{ padding: 20 }}>
          {inv ? (
            <>
              <h1 style={{ fontSize: 18, margin: '0 0 4px' }}>Join {inv.orgName}</h1>
              <p className="faint" style={{ margin: '0 0 16px', fontSize: 12 }}>
                {inv.inviter ?? 'An administrator'} invited you as {inv.role === 'admin' || inv.role === 'owner' || inv.role === 'analyst' ? 'an' : 'a'} {inv.role}.
                This link works once, until {fmtWhen(inv.expiresAt)}.
              </p>
              <AcceptForm token={token} email={inv.email} existing={!!inv.existingUserId} />
            </>
          ) : (
            <>
              <h1 style={{ fontSize: 18, margin: '0 0 4px' }}>Invitation not valid</h1>
              <p className="faint" style={{ margin: 0, fontSize: 12 }}>This link has been used, withdrawn or has expired (links last 72 hours). Ask the person who invited you to send a new one.</p>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
