import { redirect } from 'next/navigation';
import { getActor } from '@/lib/auth/actor';
import { LoginForm } from './form';

export const metadata = { title: 'Sign in · Signal' };

export default async function LoginPage() {
  if (await getActor()) redirect('/');
  return (
    <div className="login-wrap">
      <div className="login">
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 6 }}>
          <div className="logo"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" aria-hidden="true"><path d="M2 12h4l3-7 6 14 3-7h4" /></svg></div>
          <div style={{ lineHeight: 1.15 }}><div style={{ fontWeight: 600 }}>Signal</div><div className="faint" style={{ fontSize: 11 }}>Gempro / AiVACO group</div></div>
        </div>
        <div className="card" style={{ padding: 20 }}>
          <h1 style={{ fontSize: 18, margin: '0 0 4px' }}>Sign in</h1>
          <p className="faint" style={{ margin: '0 0 16px', fontSize: 12 }}>Internal platform. Access is logged.</p>
          <LoginForm />
        </div>
      </div>
    </div>
  );
}
