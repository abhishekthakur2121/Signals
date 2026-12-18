import Link from 'next/link';
import { Icon } from './ui';

/**
 * Previous / next links for a keyset-paginated list. `href(cursor, dir)` must keep the page's
 * filters (search, tab, tag...) so moving between pages never loses them.
 */
export function Pager({ prev, next, href, first }: {
  prev: string | null; next: string | null; href: (cursor: string, dir: 'next' | 'prev') => string; first?: string | null;
}) {
  if (!prev && !next && !first) return null;
  return (
    <nav className="filters" aria-label="Pages" style={{ justifyContent: 'flex-end', padding: '10px 14px', margin: 0 }}>
      {first && <Link className="btn" href={first}>First page</Link>}
      {prev ? <Link className="btn" href={href(prev, 'prev')} rel="prev"><span style={{ display: 'inline-flex', transform: 'rotate(180deg)' }}><Icon n="chevR" s={14} /></span>Previous 50</Link>
        : <span className="btn" aria-disabled="true" style={{ opacity: 0.5 }}>Previous 50</span>}
      {next ? <Link className="btn" href={href(next, 'next')} rel="next">Next 50<Icon n="chevR" s={14} /></Link>
        : <span className="btn" aria-disabled="true" style={{ opacity: 0.5 }}>Next 50</span>}
    </nav>
  );
}
