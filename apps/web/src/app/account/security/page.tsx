import { remainingRecoveryCodes, users } from '@signal/db';
import { eq } from 'drizzle-orm';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import QRCode from 'qrcode';
import { OnceForm } from '@/components/once-form';
import { Icon } from '@/components/ui';
import { getActorForMfaSetup } from '@/lib/auth/actor';
import { openTotpSecret } from '@/lib/auth/mfa';
import { formatManualKey, totpUri } from '@/lib/auth/totp';
import { db } from '@/lib/db';
import { fmtWhen } from '@/lib/org';
import { cancelEnrollmentAction, confirmEnrollmentAction, disableMfaAction, regenerateCodesAction, startEnrollmentAction } from './actions';

export const metadata = { title: 'Two-factor login · Signal' };

const codeInput = (label: string, placeholder = '123456') => (
  <label className="field"><span>{label}</span>
    <input className="input mono" name="code" autoComplete="one-time-code" required maxLength={40} placeholder={placeholder} /></label>
);

export default async function SecurityPage({ searchParams }: { searchParams: Promise<{ required?: string; used?: string; done?: string }> }) {
  const actor = await getActorForMfaSetup();
  if (!actor) redirect('/login');
  const sp = await searchParams;
  const [u] = await db().select().from(users).where(eq(users.id, actor.userId)).limit(1);
  if (!u) redirect('/login');
  const enabled = !!u.mfaEnabledAt;
  const pending = !enabled && !!u.mfaSecretEnc;
  const left = enabled ? await remainingRecoveryCodes(db(), u.id) : 0;

  let qr: string | null = null;
  let manual = '';
  if (pending) {
    const secret = openTotpSecret(u.id, u.mfaSecretEnc!);
    const svg = await QRCode.toString(totpUri(secret, u.email), { type: 'svg', margin: 1, errorCorrectionLevel: 'M', width: 200 });
    qr = `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`;
    manual = formatManualKey(secret);
  }

  return (
    <div className="login-wrap" style={{ alignItems: 'flex-start', paddingTop: 48 }}>
      <div className="login" style={{ width: 560, maxWidth: '100%' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 6 }}>
          <div className="logo"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" aria-hidden="true"><path d="M2 12h4l3-7 6 14 3-7h4" /></svg></div>
          <div style={{ lineHeight: 1.15 }}><div style={{ fontWeight: 600 }}>Signal</div><div className="faint" style={{ fontSize: 11 }}>{actor.name} · {actor.email}</div></div>
          {(!actor.mfaRequired || enabled) && <Link href="/" className="btn ghost" style={{ marginLeft: 'auto' }}>Back to Signal</Link>}
        </div>
        <div className="card stack" style={{ padding: 20 }}>
          <div>
            <h1 style={{ fontSize: 18, margin: '0 0 4px' }}>Two-factor login</h1>
            <p className="faint" style={{ margin: 0, fontSize: 12 }}>After your password, Signal asks for a 6-digit code from an authenticator app on your phone (for example Microsoft Authenticator, Google Authenticator or 1Password). Someone who learns your password still cannot sign in.</p>
          </div>

          {sp.required && !enabled && (
            <div className="banner warn"><Icon n="lock" s={14} /><span>A business you belong to requires two-factor login. Set it up to continue using Signal.</span></div>
          )}
          {sp.used === 'recovery' && (
            <div className="banner warn"><Icon n="alert" s={14} /><span>You signed in with a recovery code. You have {left} left. If your phone is lost, create new codes below and set up the app again.</span></div>
          )}
          {sp.done === 'off' && <div className="banner ok"><Icon n="check" s={14} /><span>Two-factor login is off.</span></div>}

          {enabled && (
            <>
              <div className="banner ok"><Icon n="shield" s={14} /><span><b>On</b> since {fmtWhen(u.mfaEnabledAt)}. {left} of 10 recovery codes left.</span></div>
              <div>
                <h2 className="sec-t">New recovery codes</h2>
                <p className="faint" style={{ fontSize: 12, margin: '0 0 8px' }}>Replaces all your recovery codes. Enter a code from your app to confirm.</p>
                <OnceForm action={regenerateCodesAction} submitLabel="Create new codes" primary={false} className="form-grid">{codeInput('Code from your app')}</OnceForm>
              </div>
              <div>
                <h2 className="sec-t">Turn off</h2>
                {actor.mfaRequired
                  ? <p className="faint" style={{ fontSize: 12 }}>A business you belong to requires two-factor login, so it cannot be turned off.</p>
                  : <OnceForm action={disableMfaAction} submitLabel="Turn off two-factor login" primary={false} confirm="Turn off two-factor login?" className="form-grid">
                      {codeInput('Code from your app, or a recovery code', '123456 or XXXX-XXXX-XXXX-XXXX')}
                    </OnceForm>}
              </div>
            </>
          )}

          {pending && qr && (
            <>
              <ol style={{ margin: 0, paddingLeft: 18, fontSize: 12.5, lineHeight: 1.6 }}>
                <li>Open your authenticator app and add an account.</li>
                <li>Scan this QR code, or type the key below.</li>
                <li>Enter the 6-digit code the app shows.</li>
              </ol>
              <div style={{ display: 'flex', gap: 16, alignItems: 'center', flexWrap: 'wrap' }}>
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={qr} width={200} height={200} alt="QR code for your authenticator app" style={{ background: '#fff', borderRadius: 8, padding: 6 }} />
                <div style={{ minWidth: 0 }}>
                  <div className="faint" style={{ fontSize: 11.5 }}>Key (if you cannot scan)</div>
                  <div className="mono" style={{ fontSize: 14, letterSpacing: 1, overflowWrap: 'anywhere' }}>{manual}</div>
                  <div className="faint" style={{ fontSize: 11.5, marginTop: 6 }}>Time-based, 6 digits, every 30 seconds</div>
                </div>
              </div>
              <OnceForm action={confirmEnrollmentAction} submitLabel="Turn on two-factor login" className="form-grid">{codeInput('Code from your app')}</OnceForm>
              <p className="faint" style={{ fontSize: 12, margin: 0 }}>After it is on, save your recovery codes, then <Link href="/">continue to Signal</Link>.</p>
              <form action={cancelEnrollmentAction}><button className="btn ghost" type="submit">Cancel setup</button></form>
            </>
          )}

          {!enabled && !pending && (
            <form action={startEnrollmentAction}><button className="btn primary" type="submit"><Icon n="shield" s={14} />Set up two-factor login</button></form>
          )}
        </div>
      </div>
    </div>
  );
}
