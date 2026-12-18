import { sql } from 'drizzle-orm';
import { csvRecords } from './csv-stream';
import { normalizeEmail } from './email';
import { isValidTimezone } from './deliverability/sendwindow';
import { rowsOf, scopeTo, withTenant, type Db, type TenantContext } from './tenant';

/**
 * Streaming contact import. Reads a CSV of any size record by record, validates each row with the
 * same rules as adding one contact, drops repeated addresses, and upserts in batches (one multi-row
 * INSERT ... ON CONFLICT per batch, one short transaction each).
 *
 * GDPR/PECR rules, unchanged from the original import:
 *   - one recipient type and lawful basis for the whole file, recorded with the source and time;
 *   - an existing contact's status is never changed (an unsubscribe, bounce or suppression sticks)
 *     and its recorded basis/consent evidence is never overwritten; name/company from the file are
 *     taken (a blank cell never erases a value) and tags are merged;
 *   - erased contacts (a GDPR erasure) are never re-added or touched;
 *   - suppressions are not consulted here: they are enforced by the pre-send check on every email,
 *     which nothing can bypass.
 */

export const CONTACT_EMAIL = /^[^@\s<>"',;]{1,64}@[^@\s<>"',;]+\.[^@\s<>"',;]{2,}$/;
export const RECIPIENT_TYPES = ['corporate', 'individual', 'unknown'] as const;
export const LAWFUL_BASES = ['legitimate_interests', 'consent', 'contract', 'soft_opt_in'] as const;

/** Tags: lower-case, [a-z0-9-] only, at most 10. */
export function parseTags(v: string): string[] {
  const out: string[] = [];
  for (const raw of v.split(/[,;]/)) {
    const t = raw.trim().toLowerCase().replace(/\s+/g, '-').replace(/[^a-z0-9-]/g, '').slice(0, 40);
    if (t && !out.includes(t)) out.push(t);
    if (out.length >= 10) break;
  }
  return out;
}

type Field = 'email' | 'firstName' | 'lastName' | 'company' | 'tags' | 'timezone';
export const CSV_COLUMN_ALIASES: Record<string, Field> = {
  email: 'email', 'email address': 'email', 'e-mail': 'email', 'e-mail address': 'email', mail: 'email', 'work email': 'email',
  'first name': 'firstName', firstname: 'firstName', forename: 'firstName', 'given name': 'firstName',
  'last name': 'lastName', lastname: 'lastName', surname: 'lastName', 'family name': 'lastName',
  company: 'company', organisation: 'company', organization: 'company', 'company name': 'company', account: 'company',
  tags: 'tags', tag: 'tags',
  timezone: 'timezone', 'time zone': 'timezone', tz: 'timezone',
};

const clean = (v: string | undefined, max: number) => {
  const s = (v ?? '').trim().slice(0, max);
  return s || null;
};

export interface ImportOptions {
  orgId: string;
  recipientType: (typeof RECIPIENT_TYPES)[number];
  lawfulBasis: (typeof LAWFUL_BASES)[number];
  source: string;
  /** Tags added to every row. */
  batchTags: string[];
  /** Rows per INSERT (default 1000). */
  batchSize?: number;
  /** Stop after this many data rows (default 1,000,000). */
  maxRows?: number;
  /** Stop after this many bytes (default 100 MB). Count only applies to byte chunks. */
  maxBytes?: number;
}

export type RejectReason = 'invalid_email' | 'duplicate_in_file' | 'erased';
export interface RejectedRow { line: number; email: string; reason: RejectReason }
export interface ImportCounts { rows: number; added: number; updated: number; skipped: number }
export interface ImportHooks {
  /** After every committed batch. */
  onProgress?: (c: ImportCounts) => void | Promise<void>;
  /** For the downloadable error report. Called in file order within a batch. */
  onReject?: (rows: RejectedRow[]) => void | Promise<void>;
}
export type ImportResult =
  | ({ ok: true } & ImportCounts)
  | ({ ok: false; error: 'header' | 'toobig' | 'toomany' | 'malformed'; message: string } & ImportCounts);

interface Item { line: number; email: string; norm: string; first: string | null; last: string | null; company: string | null; tags: string[]; tz: string | null }

export async function importContactsCsv(
  db: Db, ctx: TenantContext, input: AsyncIterable<Uint8Array | string>, opts: ImportOptions, hooks: ImportHooks = {},
): Promise<ImportResult> {
  const scoped = scopeTo(ctx, opts.orgId); // throws unless the caller may act on this business
  const batchSize = Math.min(Math.max(opts.batchSize ?? 1000, 1), 5000);
  const maxRows = opts.maxRows ?? 1_000_000;
  const maxBytes = opts.maxBytes ?? 100 * 1024 * 1024;
  const counts: ImportCounts = { rows: 0, added: 0, updated: 0, skipped: 0 };
  // Normalised addresses seen so far. ~60 bytes each: 100k rows is a few MB, the file itself is never held.
  const seen = new Set<string>();
  let batch: Item[] = [];
  let rejects: RejectedRow[] = [];
  let cols: (Field | null)[] | null = null;
  let line = 0;
  let bytes = 0;

  const counted = (async function* () {
    for await (const chunk of input) {
      if (typeof chunk !== 'string') {
        bytes += chunk.byteLength;
        if (bytes > maxBytes) throw new LimitError('toobig', `The file is over ${Math.round(maxBytes / 1024 / 1024)} MB.`);
      }
      yield chunk;
    }
  })();

  const flush = async () => {
    if (batch.length) {
      const items = batch;
      batch = [];
      const kept = await upsertBatch(db, scoped, opts, items);
      for (const it of items) {
        const inserted = kept.get(it.norm);
        if (inserted === undefined) { counts.skipped++; rejects.push({ line: it.line, email: it.email, reason: 'erased' }); }
        else if (inserted) counts.added++;
        else counts.updated++;
      }
    }
    if (rejects.length) {
      const r = rejects.sort((x, y) => x.line - y.line);
      rejects = [];
      await hooks.onReject?.(r);
    }
    await hooks.onProgress?.({ ...counts });
  };

  try {
    for await (const rec of csvRecords(counted)) {
      line++;
      if (!cols) {
        const header = rec.map((h) => h.trim().toLowerCase().replace(/[_\s]+/g, ' '));
        cols = header.map((h) => CSV_COLUMN_ALIASES[h] ?? null);
        if (!cols.includes('email')) return { ok: false, error: 'header', message: 'The first row must name the columns, and one of them must be "email".', ...counts };
        continue;
      }
      if (counts.rows >= maxRows) throw new LimitError('toomany', `The file has more than ${maxRows.toLocaleString('en-GB')} rows.`);
      counts.rows++;
      const get = (k: Field) => { const i = cols!.indexOf(k); return i >= 0 ? rec[i] : undefined; };
      const email = (get('email') ?? '').trim().slice(0, 320);
      const norm = normalizeEmail(email);
      if (!CONTACT_EMAIL.test(email)) { counts.skipped++; rejects.push({ line, email, reason: 'invalid_email' }); continue; }
      if (seen.has(norm)) { counts.skipped++; rejects.push({ line, email, reason: 'duplicate_in_file' }); continue; }
      seen.add(norm);
      batch.push({
        line, email, norm, first: clean(get('firstName'), 100), last: clean(get('lastName'), 100), company: clean(get('company'), 200),
        tags: parseTags([...opts.batchTags, get('tags') ?? ''].join(',')),
        tz: (() => { const t = (get('timezone') ?? '').trim(); return isValidTimezone(t) ? t : null; })(),
      });
      if (batch.length >= batchSize) await flush();
    }
    if (!cols) return { ok: false, error: 'header', message: 'The file is empty.', ...counts };
    await flush();
    return { ok: true, ...counts };
  } catch (e) {
    if (e instanceof LimitError || (e as Error).name === 'CsvError') {
      // Rows already committed stay imported; report where it stopped.
      await flush().catch(() => undefined);
      return { ok: false, error: e instanceof LimitError ? e.code : 'malformed', message: (e as Error).message, ...counts };
    }
    throw e;
  }
}

class LimitError extends Error {
  constructor(readonly code: 'toobig' | 'toomany', message: string) { super(message); }
}

/**
 * One multi-row upsert. Rows travel as a single JSON parameter (jsonb_to_recordset), so a batch of
 * 1000 is one round trip and one bound value, with no SQL built from data.
 * Returns normalised email -> true (inserted) / false (updated); erased contacts are absent.
 */
async function upsertBatch(db: Db, ctx: TenantContext, o: ImportOptions, items: Item[]): Promise<Map<string, boolean>> {
  const json = JSON.stringify(items.map((i) => ({ email: i.email, email_normalized: i.norm, first_name: i.first, last_name: i.last, company: i.company, tags: i.tags, timezone: i.tz })));
  const rows = await withTenant(db, ctx, async (tx) => rowsOf<{ email_normalized: string; inserted: boolean }>(await tx.execute(sql`
    INSERT INTO contacts (organization_id, email, email_normalized, first_name, last_name, company, recipient_type,
                          lawful_basis, source, collected_at, tags, timezone)
    SELECT ${o.orgId}::uuid, r.email, r.email_normalized, r.first_name, r.last_name, r.company, ${o.recipientType}, ${o.lawfulBasis},
           ${o.source}, now(), ARRAY(SELECT jsonb_array_elements_text(r.tags)), r.timezone
    FROM jsonb_to_recordset(${json}::jsonb) AS r(email text, email_normalized text, first_name text, last_name text, company text, tags jsonb, timezone text)
    ON CONFLICT (organization_id, email_normalized) DO UPDATE SET
      first_name = COALESCE(EXCLUDED.first_name, contacts.first_name),
      last_name  = COALESCE(EXCLUDED.last_name, contacts.last_name),
      company    = COALESCE(EXCLUDED.company, contacts.company),
      timezone   = COALESCE(EXCLUDED.timezone, contacts.timezone),
      tags       = (SELECT COALESCE(array_agg(DISTINCT t), '{}') FROM unnest(contacts.tags || EXCLUDED.tags) AS t)
    WHERE contacts.status <> 'erased'
    RETURNING email_normalized, (xmax = 0) AS inserted`)));
  return new Map(rows.map((r) => [r.email_normalized, r.inserted === true || (r.inserted as unknown) === 't']));
}
