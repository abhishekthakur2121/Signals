import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { importContactsCsv, type ImportCounts, type RejectedRow } from '../src/contact-import';
import { CsvStreamParser, csvRecords } from '../src/csv-stream';
import { rowsOf, withTenant } from '../src/tenant';
import { asApp, freshDb } from './helpers';

let env: Awaited<ReturnType<typeof freshDb>>;
const id = () => randomUUID();
const g = id(), a = id(), b = id();
const ctxA = { userId: null, groupId: g, orgIds: [a] };
const ctxB = { userId: null, groupId: g, orgIds: [b] };
const base = { orgId: a, recipientType: 'corporate' as const, lawfulBasis: 'legitimate_interests' as const, source: 'test import', batchTags: ['bulk'] };

/** Yields the text in uneven pieces so records, quotes and CRLFs straddle chunk boundaries. */
async function* chunked(text: string, sizes = [7, 1, 4096, 3, 65_536, 2]) {
  const bytes = new TextEncoder().encode(text);
  let i = 0, k = 0;
  while (i < bytes.length) {
    const n = sizes[k++ % sizes.length]!;
    yield bytes.subarray(i, i + n);
    i += n;
  }
}

function emailFor(i: number): string {
  if (i === 3) return 'unsub@corp.test';
  if (i === 4) return 'erased@corp.test';
  if (i % 50 === 49) return `USER${i - 10}@CORP${(i - 10) % 37}.TEST`; // repeat of an earlier row, different case
  if (i % 97 === 5) return `not-an-email-${i}`;
  return `user${i}@corp${i % 37}.test`;
}

/** A large CSV generated row by row (never built as one string by the importer). */
async function* bigCsv(rows: number) {
  yield 'Email,First Name,Last_Name,Company,Tags\r\n';
  let buf = '';
  for (let i = 0; i < rows; i++) {
    const email = emailFor(i);
    const company = i % 10 === 0 ? `"Acme, ""Holdings""\nLtd"` : `Co ${i % 13}`;
    buf += `${email},First${i},Last${i},${company},${i % 3 === 0 ? 'vip;london' : ''}\r\n`;
    if (buf.length > 50_000) { yield buf; buf = ''; }
  }
  if (buf) yield buf;
}

beforeAll(async () => {
  env = await freshDb();
  const q = (s: string, p: unknown[] = []) => env.pg.query(s, p);
  await q(`INSERT INTO groups (id, name) VALUES ($1,'G')`, [g]);
  await q(`INSERT INTO organizations (id, group_id, slug, name) VALUES ($1,$3,'biz-a','A'), ($2,$3,'biz-b','B')`, [a, b, g]);
  await q(`INSERT INTO contacts (organization_id, email, email_normalized, status, recipient_type, lawful_basis, tags) VALUES
    ($1,'unsub@corp.test','unsub@corp.test','unsubscribed','corporate','consent','{old}'),
    ($1,'erased@corp.test','erased@corp.test','erased','corporate','consent','{}'),
    ($2,'user0@corp0.test','user0@corp0.test','active','individual','consent','{}')`, [a, b]);
  await asApp(env.pg);
}, 60_000);
afterAll(() => env.pg.close());

describe('streaming CSV parser', () => {
  it('gives the same records however the text is split', () => {
    const text = '﻿email,name\r\n"a@x.test","Smith, ""Jo""\r\nline 2"\r\n\r\nb@x.test,Bo\rc@x.test,"Cy"\nd@x.test,Di';
    const expected = [['email', 'name'], ['a@x.test', 'Smith, "Jo"\r\nline 2'], ['b@x.test', 'Bo'], ['c@x.test', 'Cy'], ['d@x.test', 'Di']];
    for (let cut = 0; cut <= text.length; cut++) {
      for (const step of [1, 2, 3, cut || 1]) {
        const p = new CsvStreamParser();
        const out: string[][] = [];
        out.push(...p.push(text.slice(0, cut)));
        for (let i = cut; i < text.length; i += step) out.push(...p.push(text.slice(i, i + step)));
        out.push(...p.end());
        expect(out, `cut ${cut} step ${step}`).toEqual(expected);
      }
    }
  });

  it('decodes multi-byte characters split across byte chunks', async () => {
    const out: string[][] = [];
    for await (const r of csvRecords(chunked('email,name\nz@x.test,Zoë Ångström 😀\n', [1]))) out.push(r);
    expect(out[1]).toEqual(['z@x.test', 'Zoë Ångström 😀']);
  });

  it('refuses a runaway record (missing closing quote) instead of buffering the file', () => {
    const p = new CsvStreamParser(100);
    expect(() => p.push(`email\n"${'x'.repeat(200)}`)).toThrow(/longer than 100/);
  });
});

describe('streaming contact import', () => {
  it('imports 20,000 rows in batches of 1000 with validation, de-duplication and the GDPR rules', async () => {
    const N = 20_000;
    const progress: ImportCounts[] = [];
    const rejects: RejectedRow[] = [];
    const r = await importContactsCsv(env.db, ctxA, bigCsv(N), { ...base, batchSize: 1000 }, {
      onProgress: (c) => { progress.push(c); },
      onReject: (rows) => { rejects.push(...rows); },
    });

    // Expected outcome, simulated from the generator's addresses.
    let invalid = 0, dupes = 0;
    const seen = new Set<string>();
    for (let i = 0; i < N; i++) {
      const e = emailFor(i);
      if (!e.includes('@')) invalid++;
      else if (seen.has(e.toLowerCase())) dupes++;
      else seen.add(e.toLowerCase());
    }
    const valid = seen.size; // includes unsub (updated) and erased (skipped)
    expect(invalid).toBeGreaterThan(100);
    expect(dupes).toBeGreaterThan(300);
    expect(r).toEqual({ ok: true, rows: N, added: valid - 2, updated: 1, skipped: invalid + dupes + 1 });
    expect(progress.length).toBeGreaterThanOrEqual(Math.floor(valid / 1000));
    expect(progress.at(-1)).toMatchObject({ rows: N, added: valid - 2 });

    // Error report: every rejected row with its line number (header is line 1) and reason.
    expect(rejects).toHaveLength(invalid + dupes + 1);
    expect(rejects.filter((x) => x.reason === 'invalid_email')).toHaveLength(invalid);
    expect(rejects.filter((x) => x.reason === 'duplicate_in_file')).toHaveLength(dupes);
    expect(rejects.find((x) => x.reason === 'erased')).toEqual({ line: 6, email: 'erased@corp.test', reason: 'erased' });
    expect(rejects.find((x) => x.email === 'USER39@CORP2.TEST')).toEqual({ line: 51, email: 'USER39@CORP2.TEST', reason: 'duplicate_in_file' });

    const rows = await withTenant(env.db, ctxA, async (tx) => rowsOf<{ email: string; status: string; first_name: string | null; company: string | null;
      tags: string[]; lawful_basis: string; recipient_type: string; source: string | null }>(await tx.execute(sql`
      SELECT email, status, first_name, company, tags, lawful_basis, recipient_type, source FROM contacts ORDER BY email`)));
    expect(rows).toHaveLength(valid);
    const by = new Map(rows.map((x) => [x.email, x]));
    // Existing unsubscribed contact: status and recorded basis untouched, blanks filled, tags merged.
    expect(by.get('unsub@corp.test')).toMatchObject({ status: 'unsubscribed', lawful_basis: 'consent', first_name: 'First3', source: null });
    expect([...by.get('unsub@corp.test')!.tags].sort()).toEqual(['bulk', 'london', 'old', 'vip']);
    // Erased contact: untouched.
    expect(by.get('erased@corp.test')).toMatchObject({ status: 'erased', first_name: null });
    // New contacts carry the file's basis, type, source and tags; quoted fields survive.
    expect(by.get('user0@corp0.test')).toMatchObject({ status: 'active', recipient_type: 'corporate', lawful_basis: 'legitimate_interests',
      source: 'test import', company: 'Acme, "Holdings"\nLtd' });
    expect([...by.get('user0@corp0.test')!.tags].sort()).toEqual(['bulk', 'london', 'vip']);
    expect(by.get('user1@corp1.test')!.tags).toEqual(['bulk']);

    // The other business's contact with the same address is untouched.
    const [other] = await withTenant(env.db, ctxB, async (tx) => rowsOf<{ recipient_type: string; n: number }>(await tx.execute(sql`
      SELECT recipient_type, (SELECT count(*)::int FROM contacts) AS n FROM contacts`)));
    expect(other).toEqual({ recipient_type: 'individual', n: 1 });
  }, 120_000);

  it('importing known addresses again adds nobody and changes no status', async () => {
    const r = await importContactsCsv(env.db, ctxA, chunked('email,company\r\nuser1@corp1.test,New Co\r\nunsub@corp.test,\r\n'), base);
    expect(r).toEqual({ ok: true, rows: 2, added: 0, updated: 2, skipped: 0 });
    const [c] = await withTenant(env.db, ctxA, async (tx) => rowsOf<{ company: string }>(await tx.execute(sql`
      SELECT company FROM contacts WHERE email_normalized = 'user1@corp1.test'`)));
    expect(c?.company).toBe('New Co'); // same rule as before: details in the file win, blanks never erase
  });

  it('rejects a file without an email column before writing anything', async () => {
    const r = await importContactsCsv(env.db, ctxA, chunked('name,company\nJo,Acme\n'), base);
    expect(r).toMatchObject({ ok: false, error: 'header', rows: 0, added: 0 });
  });

  it('stops at the row limit and reports what was imported', async () => {
    const csv = 'email\n' + Array.from({ length: 30 }, (_, i) => `limit${i}@x.test`).join('\n');
    const r = await importContactsCsv(env.db, ctxA, chunked(csv), { ...base, maxRows: 25, batchSize: 10 });
    expect(r).toMatchObject({ ok: false, error: 'toomany', rows: 25, added: 25 });
  });

  it('stops at the byte limit', async () => {
    const r = await importContactsCsv(env.db, ctxA, chunked('email\n' + 'big@x.test\n'.repeat(500), [100]), { ...base, maxBytes: 1000 });
    expect(r).toMatchObject({ ok: false, error: 'toobig' });
  });

  it('cannot write into a business outside the caller\'s scope', async () => {
    await expect(importContactsCsv(env.db, ctxB, chunked('email\nsneaky@x.test\n'), base)).rejects.toThrow();
  });
});
