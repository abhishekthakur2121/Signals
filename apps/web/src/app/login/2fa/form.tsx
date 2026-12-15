'use client';

import { useActionState } from 'react';
import { cancelMfaAction, verifyMfaAction, type MfaState } from './actions';

export function MfaForm() {
  const [state, action, pending] = useActionState<MfaState, FormData>(verifyMfaAction, {});
  return (
    <>
      <form action={action} style={{ display: 'flex', flexDirection: 'column', gap: 12 }} noValidate>
        <label className="field">
          Code
          <input className="input mono" name="code" autoComplete="one-time-code" inputMode="text" required maxLength={40} autoFocus
            placeholder="123456 or XXXX-XXXX-XXXX-XXXX" />
        </label>
        {state.error && <div className="err" role="alert">{state.error}</div>}
        <button className="btn primary lg" type="submit" disabled={pending}>{pending ? 'Checking…' : 'Verify and sign in'}</button>
      </form>
      <form action={cancelMfaAction} style={{ marginTop: 10 }}>
        <button className="btn ghost" type="submit" style={{ width: '100%', justifyContent: 'center' }}>Cancel and start again</button>
      </form>
    </>
  );
}
