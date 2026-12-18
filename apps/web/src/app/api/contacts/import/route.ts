import { importContactsCsv, LAWFUL_BASES, parseTags, RECIPIENT_TYPES, withTenant, type RejectedRow } from '@signal/db';
import { revalidatePath } from 'next/cache';
import { NextResponse } from 'next/server';
import { audit } from '@/lib/audit';
import { getActor, tenantContext } from '@/lib/auth/actor';
import { can, resolveScope } from '@/lib/auth/permissions';
import { clientIp } from '@/lib/auth/request';
import { invalidateBusiness } from '@/lib/cache';
import { db } from '@/lib/db';

/**
 * Streaming CSV contact import.
 *
 *   POST /api/contacts/import?biz=<slug>&recipient_type=..&lawful_basis=..&source=..&tag=..&name=<file name>
 *   body: the raw CSV file (Content-Type text/csv), read as a stream: the file is never held in memory.
 *
 * The response is NDJSON, one line per committed batch of 1000 rows:
 *   {"type":"progress","rows":..,"added":..,"updated":..,"skipped":..}
 *   {"type":"rejected","rows":[{"line":..,"email":..,"reason":..}]}   (for the downloadable error report)
 *   {"type":"done", ...counts} or {"type":"error","error":"header|toobig|toomany|malformed|...","message":..}
 *
 * Same permission ('edit') and audit record as the old form import. Only same-origin requests are
 * accepted (the session cookie is SameSite=Lax, and the Origin header is checked as well).
 */
export const dynamic = 'force-dynamic';

const MAX_BYTES = Math.max(1, Number(process.env.IMPORT_MAX_MB ?? 100)) * 1024 * 1024;
const MAX_ROWS = Math.max(1, Number(process.env.IMPORT_MAX_ROWS ?? 1_000_000));
/** Rejected rows sent back for the error report; beyond this only the count is reported. */
const MAX_REPORTED_REJECTS = 100_000;

function sameOrigin(req: Request): boolean {
  const origin = req.headers.get('origin');
  if (!origin) return false;
  const host = (process.env.TRUST_PROXY === '1' && req.headers.get('x-forwarded-host')) || req.headers.get('host');
  try { return new URL(origin).host === host; } catch { return false; }
}

async function* chunksOf(body: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
  const reader = body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      if (value) yield value;
    }
  } finally {
    reader.releaseLock();
  }
}

export async function POST(req: Request) {
  const actor = await getActor();
  if (!actor) return NextResponse.json({ error: 'unauthenticated' }, { status: 401 });
  if (!sameOrigin(req)) return NextResponse.json({ error: 'forbidden' }, { status: 403 });
  const url = new URL(req.url);
  const p = (k: string, max: number) => (url.searchParams.get(k) ?? '').trim().slice(0, max);
  const scope = resolveScope(actor, p('biz', 100));
  if (scope.kind !== 'org' || !can(actor, scope.org.id, 'edit')) return NextResponse.json({ error: 'forbidden' }, { status: 403 });
  const type = p('recipient_type', 40), basis = p('lawful_basis', 40);
  if (!(RECIPIENT_TYPES as readonly string[]).includes(type) || !(LAWFUL_BASES as readonly string[]).includes(basis)) {
    return NextResponse.json({ error: 'basis' }, { status: 400 });
  }
  const length = Number(req.headers.get('content-length') ?? 0);
  if (length > MAX_BYTES) return NextResponse.json({ error: 'toobig' }, { status: 413 });
  if (!req.body) return NextResponse.json({ error: 'nofile' }, { status: 400 });

  const org = scope.org;
  const ctx = tenantContext(actor, [org.id]);
  const ip = await clientIp();
  const source = p('source', 100) || 'csv import';
  const batchTags = parseTags(p('tag', 200));
  const fileName = p('name', 120);
  const body = req.body;

  const enc = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (o: unknown) => controller.enqueue(enc.encode(`${JSON.stringify(o)}\n`));
      let reported = 0;
      try {
        const result = await importContactsCsv(db(), ctx, chunksOf(body), {
          orgId: org.id, recipientType: type as (typeof RECIPIENT_TYPES)[number], lawfulBasis: basis as (typeof LAWFUL_BASES)[number],
          source, batchTags, batchSize: 1000, maxBytes: MAX_BYTES, maxRows: MAX_ROWS,
        }, {
          onProgress: (c) => send({ type: 'progress', ...c }),
          onReject: (rows: RejectedRow[]) => {
            const room = MAX_REPORTED_REJECTS - reported;
            if (room <= 0) return;
            const part = rows.slice(0, room);
            reported += part.length;
            send({ type: 'rejected', rows: part });
          },
        });
        const { ok: _ok, ...counts } = result;
        await withTenant(db(), ctx, (tx) => audit(tx, {
          groupId: actor.groupId, organizationId: org.id, actorUserId: actor.userId, action: 'contact.import', entityType: 'contact',
          metadata: {
            file: fileName, added: result.added, updated: result.updated, skipped: result.skipped, rows: result.rows,
            recipientType: type, lawfulBasis: basis, source, tags: batchTags, streamed: true, ...(result.ok ? {} : { stopped: result.error }),
          },
          ip,
        }));
        if (result.added || result.updated) {
          invalidateBusiness(org.id);
          revalidatePath(`/b/${org.slug}/contacts`);
        }
        send(result.ok ? { type: 'done', ...counts, rejectsReported: reported } : { type: 'error', ...counts, rejectsReported: reported });
      } catch (e) {
        console.error('[import] failed:', e instanceof Error ? e.message : e);
        send({ type: 'error', error: 'failed', message: 'The import stopped because of a server error. Rows already shown as added were saved.' });
      } finally {
        controller.close();
      }
    },
  });
  return new Response(stream, {
    headers: { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
  });
}
