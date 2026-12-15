import Link from 'next/link';
import { Icon } from '@/components/ui';

export const metadata = { title: 'Page not found · Signal' };

export default function NotFound() {
  return (
    <div className="login-wrap">
      <div className="card" style={{ width: 'min(440px, 100%)' }}>
        <div className="empty" style={{ padding: '40px 28px' }}>
          <div className="ic"><Icon n="search" s={18} /></div>
          <h4>We couldn't find that page</h4>
          <p>The link may be out of date, or the item may have been removed. Nothing has changed in your account.</p>
          <div style={{ display: 'flex', gap: 8, marginTop: 8, flexWrap: 'wrap', justifyContent: 'center' }}>
            <Link className="btn primary" href="/">Go to the dashboard</Link>
          </div>
        </div>
      </div>
    </div>
  );
}
