import { requestIdFrom } from '@signal/db/log';
import { NextResponse, type NextRequest } from 'next/server';

/** Health checks for load balancers and orchestrators: no session, no sensitive detail. */
const HEALTH = new Set(['/api/healthz', '/api/readyz']);

/**
 * Per-request CSP nonce + coarse auth gate. The real session check happens server-side in
 * getActor() (this only avoids rendering protected pages for requests with no cookie at all).
 * Every request gets an x-request-id (the caller's, if it looks sane), passed on to the page or
 * route and echoed in the response, so a log line can be matched to a request.
 */
export function middleware(req: NextRequest) {
  const requestId = requestIdFrom(req.headers.get('x-request-id'));
  const withId = <R extends Response>(res: R): R => { res.headers.set('X-Request-Id', requestId); return res; };
  const nonce = btoa(crypto.randomUUID());
  const dev = process.env.NODE_ENV !== 'production';
  const csp = [
    `default-src 'self'`,
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${dev ? ` 'unsafe-eval'` : ''}`,
    // Inline style attributes are used by the chart/layout components; no inline <style> injection from data.
    `style-src 'self' 'unsafe-inline'`,
    `img-src 'self' data:`,
    `font-src 'self'`,
    `connect-src 'self'${dev ? ' ws:' : ''}`,
    `frame-ancestors 'none'`,
    `form-action 'self'`,
    `base-uri 'none'`,
    `object-src 'none'`,
    ...(dev ? [] : ['upgrade-insecure-requests']),
  ].join('; ');

  const headers = new Headers(req.headers);
  headers.set('x-nonce', nonce);
  headers.set('x-request-id', requestId);
  // Lets a page rebuild its own URL (used to redirect a renamed business's old links).
  headers.set('x-pathname', req.nextUrl.pathname);
  headers.set('Content-Security-Policy', csp);

  const { pathname } = req.nextUrl;
  if (HEALTH.has(pathname)) return withId(NextResponse.next({ request: { headers } }));
  // /login/2fa and /invite/<token> check their own one-time tokens. /api/v1 is authenticated by
  // API key (Authorization: Bearer) inside each route, never by the session cookie.
  const isPublic = pathname === '/login' || pathname === '/login/2fa' || /^\/invite\/[A-Za-z0-9_-]{1,100}$/.test(pathname)
    || pathname.startsWith('/api/v1/') || pathname.startsWith('/_next') || pathname === '/favicon.ico';
  const hasSession = req.cookies.has(process.env.NODE_ENV === 'production' ? '__Host-sid' : 'sid');
  if (!isPublic && !hasSession) {
    if (pathname.startsWith('/api/')) return withId(NextResponse.json({ error: 'unauthenticated' }, { status: 401 }));
    const url = req.nextUrl.clone();
    url.pathname = '/login';
    url.search = '';
    return withId(NextResponse.redirect(url));
  }

  const res = NextResponse.next({ request: { headers } });
  res.headers.set('Content-Security-Policy', csp);
  return withId(res);
}

export const config = {
  matcher: [{ source: '/((?!_next/static|_next/image|favicon.ico).*)' }],
};
