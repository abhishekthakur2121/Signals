'use client';

import { Empty } from '@/components/ui';

// Never shows error details to the user; the digest lets an admin find the server log entry.
export default function ErrorPage({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <div className="page">
      <div className="card">
        <Empty icon="alert" title="We couldn't load this page"
          body="Nothing is wrong with your campaigns; sends and tracking continue independently of this screen."
          action={<div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
            <button type="button" className="btn primary" onClick={reset}>Retry</button>
            {error.digest && <span className="faint mono" style={{ alignSelf: 'center' }}>ref {error.digest}</span>}
          </div>} />
      </div>
    </div>
  );
}
