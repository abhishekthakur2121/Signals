// Liveness: the web process is up and serving. Public (see middleware.ts); no dependencies checked.
export const dynamic = 'force-dynamic';

export function GET() {
  return Response.json({ status: 'ok' }, { headers: { 'Cache-Control': 'no-store' } });
}
