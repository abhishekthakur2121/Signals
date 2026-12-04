'use client';

import { useActionState } from 'react';
import { login, type LoginState } from './actions';

export function LoginForm() {
  const [state, action, pending] = useActionState<LoginState, FormData>(login, {});
  return (
    <form action={action} style={{ display: 'flex', flexDirection: 'column', gap: 12 }} noValidate>
      <label className="field">
        Email
        <input className="input" name="email" type="email" autoComplete="username" required maxLength={254} autoFocus />
      </label>
      <label className="field">
        Password
        <input className="input" name="password" type="password" autoComplete="current-password" required maxLength={256} />
      </label>
      {state.error && <div className="err" role="alert">{state.error}</div>}
      <button className="btn primary lg" type="submit" disabled={pending}>{pending ? 'Signing in…' : 'Sign in'}</button>
    </form>
  );
}
