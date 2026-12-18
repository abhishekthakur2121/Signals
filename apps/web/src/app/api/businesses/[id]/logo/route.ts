import { rowsOf } from '@signal/db';
import { sql } from 'drizzle-orm';
import { getActor } from '@/lib/auth/actor';
import { db } from '@/lib/db';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A business's uploaded logo, for the switcher and Businesses pages. Logos are shown to everyone
 * in the group (like the business's name and colour), never outside it. Served from our own
 * origin, so the strict Content-Security-Policy (img-src 'self') still applies. The URL carries a
 * version, so the browser can cache it until the logo changes.
 */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const actor = await getActor();
  if (!actor) return new Response(null, { status: 401, headers: { 'Cache-Control': 'no-store' } });
  const { id } = await params;
  if (!UUID.test(id)) return new Response(null, { status: 404 });
  const [row] = rowsOf<{ logo: Buffer | Uint8Array | string; logo_type: string }>(
    await db().execute(sql`SELECT logo, logo_type FROM business_logo(${actor.userId}, ${id})`));
  if (!row) return new Response(null, { status: 404, headers: { 'Cache-Control': 'no-store' } });
  const bytes = typeof row.logo === 'string'
    ? Buffer.from(row.logo.replace(/^\\x/, ''), 'hex') // text form of bytea from some drivers
    : Buffer.from(row.logo);
  const versioned = new URL(req.url).searchParams.has('v');
  return new Response(new Uint8Array(bytes), {
    headers: {
      'Content-Type': row.logo_type,
      'Content-Length': String(bytes.length),
      'Cache-Control': versioned ? 'private, max-age=31536000, immutable' : 'private, no-cache',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Content-Disposition': 'inline',
    },
  });
}
