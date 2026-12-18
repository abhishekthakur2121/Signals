'use client';

import { useActionState, useState, type CSSProperties, type ReactNode } from 'react';
import { Icon } from './ui';

/** Result of a server action that creates a secret the server will never show again. */
export interface OnceState {
  error?: string;
  /** Single secret (API key, webhook signing secret). */
  secret?: string;
  /** Several one-time values (recovery codes). */
  lines?: string[];
  title?: string;
  note?: string;
}

function CopyButton({ text }: { text: string }) {
  const [done, setDone] = useState(false);
  return (
    <button type="button" className="btn" onClick={() => { void navigator.clipboard?.writeText(text).then(() => setDone(true)); }}>
      <Icon n={done ? 'check' : 'copy'} s={14} />{done ? 'Copied' : 'Copy'}
    </button>
  );
}

/** Shows a secret once, with a clear warning that it cannot be shown again. */
export function SecretReveal({ state }: { state: OnceState }) {
  const text = state.secret ?? state.lines?.join('\n') ?? '';
  if (!text) return null;
  return (
    <div className="banner ok" role="status" style={{ flexDirection: 'column', gap: 8, marginTop: 12 }}>
      <b>{state.title ?? 'Copy this now'}</b>
      <span>{state.note ?? 'It is shown only once. Signal stores only a protected copy and cannot show it again.'}</span>
      <pre className="pre" style={{ width: '100%', margin: 0 }} aria-label="Secret value">{text}</pre>
      <div><CopyButton text={text} /></div>
    </div>
  );
}

/**
 * A form whose server action returns a one-time secret. The secret lives only in this component's
 * state (never in the URL, a cookie or the page HTML), so a reload makes it disappear.
 * Children are the form fields; the submit button is rendered here so it can show progress.
 */
export function OnceForm({ action, children, submitLabel, primary = true, confirm, className, style }: {
  action: (prev: OnceState, form: FormData) => Promise<OnceState>;
  children?: ReactNode;
  submitLabel: string;
  primary?: boolean;
  /** Ask before submitting (for actions such as rotating a secret). */
  confirm?: string;
  className?: string;
  style?: CSSProperties;
}) {
  const [state, run, pending] = useActionState<OnceState, FormData>(action, {});
  return (
    <div>
      <form action={run} className={className} style={style}
        onSubmit={(e) => { if (confirm && !window.confirm(confirm)) e.preventDefault(); }}>
        {children}
        <div className="field" style={{ justifyContent: 'flex-end' }}>
          <button className={`btn${primary ? ' primary' : ''}`} type="submit" disabled={pending}>{pending ? 'Working…' : submitLabel}</button>
        </div>
      </form>
      {state.error && <div className="err" role="alert" style={{ marginTop: 8 }}>{state.error}</div>}
      <SecretReveal state={state} />
    </div>
  );
}
