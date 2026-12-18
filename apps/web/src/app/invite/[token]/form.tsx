'use client';

import { useActionState } from 'react';
import { acceptInviteAction, type AcceptState } from './actions';

export function AcceptForm({ token, email, existing }: { token: string; email: string; existing: boolean }) {
  const [state, action, pending] = useActionState<AcceptState, FormData>(acceptInviteAction, {});
  return (
    <form action={action} style={{ display: 'flex', flexDirection: 'column', gap: 12 }} noValidate>
      <input type="hidden" name="token" value={token} />
      <label className="field">Email<input className="input" value={email} readOnly autoComplete="username" /></label>
      {existing ? (
        <label className="field">Your current Signal password
          <input className="input" name="password" type="password" autoComplete="current-password" required maxLength={256} autoFocus /></label>
      ) : (
        <>
          <label className="field">Your name<input className="input" name="name" required maxLength={120} autoComplete="name" autoFocus /></label>
          <label className="field">Choose a password
            <input className="input" name="password" type="password" autoComplete="new-password" required minLength={12} maxLength={256} />
            <small className="faint">At least 12 characters. A short phrase is easiest to remember.</small></label>
          <label className="field">Type it again
            <input className="input" name="confirm" type="password" autoComplete="new-password" required maxLength={256} /></label>
        </>
      )}
      {state.error && <div className="err" role="alert">{state.error}</div>}
      <button className="btn primary lg" type="submit" disabled={pending}>{pending ? 'Saving…' : existing ? 'Add this business to my account' : 'Create my account'}</button>
    </form>
  );
}
