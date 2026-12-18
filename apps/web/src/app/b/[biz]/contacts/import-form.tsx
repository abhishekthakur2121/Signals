'use client';

import { useRouter } from 'next/navigation';
import { useRef, useState, type FormEvent } from 'react';
import { Icon } from '@/components/ui';
import { toCsv } from '@/lib/csv';

interface Counts { rows: number; added: number; updated: number; skipped: number }
interface Reject { line: number; email: string; reason: string }
type State =
  | { phase: 'idle' }
  | { phase: 'running'; counts: Counts | null }
  | { phase: 'done'; counts: Counts; rejects: Reject[]; reportedAll: boolean; pecr: boolean }
  | { phase: 'error'; message: string; counts: Counts | null; rejects: Reject[] };

const REASON: Record<string, string> = {
  invalid_email: 'Not a valid email address',
  duplicate_in_file: 'Repeated earlier in the file',
  erased: 'Erased contact (GDPR erasure): not re-added',
};
const ERRORS: Record<string, string> = {
  header: 'The first row must name the columns, and one of them must be "email".',
  toobig: 'That file is too big. Split it into smaller files.',
  toomany: 'That file has too many rows. Split it into smaller files.',
  basis: 'Choose who the people are and the lawful basis for the whole file.',
  forbidden: 'Your role in this business does not allow importing contacts.',
  nofile: 'Choose a CSV file to import.',
};
const n = (v: number) => v.toLocaleString('en-GB');

/**
 * Uploads the CSV as a raw stream to /api/contacts/import and shows progress as each batch of 1000
 * rows is saved. Rejected rows come back with the progress and can be downloaded as a CSV report.
 */
export function ImportForm({ biz, children }: { biz: string; children: React.ReactNode }) {
  const router = useRouter();
  const [state, setState] = useState<State>({ phase: 'idle' });
  const form = useRef<HTMLFormElement>(null);

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const fd = new FormData(e.currentTarget);
    const file = fd.get('file');
    if (!(file instanceof File) || file.size === 0) { setState({ phase: 'error', message: ERRORS.nofile!, counts: null, rejects: [] }); return; }
    const q = new URLSearchParams({
      biz, recipient_type: String(fd.get('recipient_type') ?? ''), lawful_basis: String(fd.get('lawful_basis') ?? ''),
      source: String(fd.get('source') ?? ''), tag: String(fd.get('tag') ?? ''), name: file.name.slice(0, 120),
    });
    setState({ phase: 'running', counts: null });
    const rejects: Reject[] = [];
    let counts: Counts | null = null;
    try {
      const res = await fetch(`/api/contacts/import?${q}`, { method: 'POST', body: file, headers: { 'Content-Type': 'text/csv' } });
      if (!res.ok || !res.body) {
        const j = (await res.json().catch(() => ({}))) as { error?: string };
        setState({ phase: 'error', message: ERRORS[j.error ?? ''] ?? `The import failed (HTTP ${res.status}).`, counts: null, rejects });
        return;
      }
      const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
      let buf = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (value) buf += value;
        let nl: number;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          if (!line.trim()) continue;
          const m = JSON.parse(line) as { type: string; rows?: number | Reject[]; error?: string; message?: string; rejectsReported?: number } & Partial<Counts>;
          if (m.type === 'rejected' && Array.isArray(m.rows)) rejects.push(...m.rows);
          else if (m.type === 'progress') { counts = m as Counts; setState({ phase: 'running', counts }); }
          else if (m.type === 'done') {
            counts = m as Counts;
            setState({ phase: 'done', counts, rejects, reportedAll: (m.rejectsReported ?? 0) >= counts.skipped,
              pecr: fd.get('recipient_type') === 'individual' && fd.get('lawful_basis') === 'legitimate_interests' });
            router.refresh();
          } else if (m.type === 'error') {
            if (typeof m.rows === 'number') counts = m as Counts;
            setState({ phase: 'error', message: ERRORS[m.error ?? ''] ?? m.message ?? 'The import stopped.', counts, rejects });
            if (counts?.added || counts?.updated) router.refresh();
          }
        }
        if (done) break;
      }
    } catch {
      setState({ phase: 'error', message: 'The connection was lost during the import. Rows already shown as added were saved.', counts, rejects });
    }
  }

  function downloadReport(rows: Reject[]) {
    const csv = toCsv(['line', 'email', 'reason'], rows.map((r) => [r.line, r.email, REASON[r.reason] ?? r.reason]));
    const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = 'rejected-rows.csv';
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  }

  const running = state.phase === 'running';
  const c = state.phase === 'idle' ? null : state.counts;
  const rejects = state.phase === 'done' || state.phase === 'error' ? state.rejects : [];
  return (
    <>
      <form ref={form} onSubmit={submit} className="form-grid" aria-busy={running}>
        {children}
        <div className="field" style={{ justifyContent: 'flex-end' }}>
          <button className="btn primary" type="submit" disabled={running}><Icon n="upload" s={14} />{running ? 'Importing…' : 'Import'}</button>
        </div>
      </form>
      {state.phase !== 'idle' && (
        <div className={`banner ${state.phase === 'error' ? 'warn' : state.phase === 'done' ? 'ok' : 'info'}`} role="status" aria-live="polite" style={{ marginTop: 12 }}>
          <Icon n={state.phase === 'error' ? 'alert' : state.phase === 'done' ? 'check' : 'info'} s={14} />
          <span>
            {state.phase === 'running' && (c ? <>Importing… {n(c.rows)} rows read: {n(c.added)} added, {n(c.updated)} already there, {n(c.skipped)} skipped.</> : 'Uploading and checking the file…')}
            {state.phase === 'done' && <>Import finished: {n(state.counts.rows)} rows, {n(state.counts.added)} added, {n(state.counts.updated)} already there (details filled in, status unchanged), {n(state.counts.skipped)} skipped (invalid, repeated or erased addresses).
              {state.pecr && <> You saved individuals under legitimate interests: under PECR they need consent or a soft opt-in before marketing.</>}</>}
            {state.phase === 'error' && <>{state.message}{c ? <> Before it stopped: {n(c.added)} added, {n(c.updated)} already there, {n(c.skipped)} skipped.</> : null}</>}
            {rejects.length > 0 && (
              <> <button type="button" className="btn" style={{ marginLeft: 8 }} onClick={() => downloadReport(rejects)}><Icon n="download" s={14} />Download the {n(rejects.length)} rejected rows</button>
                {state.phase === 'done' && !state.reportedAll && <span className="faint"> (the first {n(rejects.length)} only)</span>}</>
            )}
          </span>
        </div>
      )}
    </>
  );
}
