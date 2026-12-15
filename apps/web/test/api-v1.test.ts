import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { generateApiKey, migrate, pgliteRunner, type Db } from '@signal/db';
import { drizzle } from 'drizzle-orm/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * The /api/v1 route handlers end to end against an in-memory Postgres with the real migrations:
 * key authentication, scopes, tenant isolation, the shared contact rules, auditing and rate limits.
 */
const g = randomUUID(), a = randomUUID(), b = randomUUID();
let pg: PGlite;
let readKey = '', writeKey = '', otherKey = '', revokedKey = '';
let leads: typeof import('../src/app/api/v1/leads/route');
let contacts: typeof import('../src/app/api/v1/contacts/route');

const req = (path: string, key: string | null, init: RequestInit = {}) =>
  new Request(`http://localhost/api/v1/${path}`, { ...init, headers: { ...(key ? { Authorization: `Bearer ${key}` } : {}), ...(init.headers ?? {}) } });
const post = (key: string, body: unknown) => contacts.POST(req('contacts', key, {
  method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' },
}));

beforeAll(async () => {
  process.env.API_RATE_LIMIT_PER_MINUTE = '25';
  pg = new PGlite();
  await migrate(pgliteRunner(pg));
  (globalThis as unknown as { __signalDb?: Db }).__signalDb = drizzle(pg) as unknown as Db;
  const q = (s: string, p: unknown[] = []) => pg.query(s, p);
  await q(`INSERT INTO groups (id, name) VALUES ($1, 'G')`, [g]);
  await q(`INSERT INTO organizations (id, group_id, slug, name) VALUES ($1, $3, 'biz-a', 'A'), ($2, $3, 'biz-b', 'B')`, [a, b, g]);
  const ca = randomUUID();
  await q(`INSERT INTO contacts (id, organization_id, email, email_normalized, status) VALUES
    ($1, $2, 'a1@corp.test', 'a1@corp.test', 'active'), (gen_random_uuid(), $3, 'b1@corp.test', 'b1@corp.test', 'active'),
    (gen_random_uuid(), $2, 'erased:x', 'gone@corp.test', 'erased')`, [ca, a, b]);
  await q(`INSERT INTO leads (organization_id, contact_id, source, status, score) VALUES ($1, $2, 'outbound', 'new', 40)`, [a, ca]);
  const mk = async (org: string, scope: string, revoked = false) => {
    const k = generateApiKey();
    await q(`INSERT INTO api_keys (organization_id, name, prefix, key_hash, scope, revoked_at) VALUES ($1, 'k', $2, decode($3, 'hex'), $4, $5)`,
      [org, k.prefix, k.hash.toString('hex'), scope, revoked ? new Date().toISOString() : null]);
    return k.key;
  };
  readKey = await mk(a, 'read');
  writeKey = await mk(a, 'write');
  otherKey = await mk(b, 'read');
  revokedKey = await mk(a, 'write', true);
  leads = await import('../src/app/api/v1/leads/route');
  contacts = await import('../src/app/api/v1/contacts/route');
});
afterAll(() => pg.close());

describe('/api/v1 authentication', () => {
  it('refuses requests without a valid, unrevoked key', async () => {
    expect((await leads.GET(req('leads', null))).status).toBe(401);
    expect((await leads.GET(req('leads', 'sig_AAAAAAAAAAAA_' + 'x'.repeat(43)))).status).toBe(401);
    expect((await leads.GET(req('leads', revokedKey))).status).toBe(401);
    const r = await leads.GET(req('leads', readKey));
    expect(r.status).toBe(200);
    expect(r.headers.get('cache-control')).toBe('no-store');
    expect(r.headers.get('x-ratelimit-limit')).toBe('25');
  });

  it('only returns the key\'s own business', async () => {
    const mine = await (await contacts.GET(req('contacts', readKey))).json() as { data: { email: string | null }[] };
    expect(mine.data.map((c) => c.email)).toContain('a1@corp.test');
    expect(mine.data.map((c) => c.email)).not.toContain('b1@corp.test');
    expect(mine.data.map((c) => c.email)).toContain(null); // erased: no address returned
    const theirs = await (await contacts.GET(req('contacts', otherKey))).json() as { data: { email: string }[] };
    expect(theirs.data.map((c) => c.email)).toEqual(['b1@corp.test']);
    const l = await (await leads.GET(req('leads', otherKey))).json() as { data: unknown[] };
    expect(l.data).toHaveLength(0);
  });

  it('lists leads with contact and paginates with a cursor', async () => {
    const r = await (await leads.GET(req('leads?limit=1', readKey))).json() as { data: { status: string; score: number; contact: { email: string } }[]; next_cursor: string | null };
    expect(r.data[0]).toMatchObject({ status: 'new', score: 40, contact: { email: 'a1@corp.test' } });
    expect(r.next_cursor).toBeNull();
    expect((await leads.GET(req('leads?status=bogus', readKey))).status).toBe(400);
    expect((await leads.GET(req('leads?cursor=nope', readKey))).status).toBe(400);
  });
});

describe('POST /api/v1/contacts', () => {
  const valid = { email: 'new@corp.test', first_name: 'New', recipient_type: 'corporate', lawful_basis: 'legitimate_interests', tags: ['api', 'Bad Tag!'] };

  it('needs a write key', async () => {
    expect((await post(readKey, valid)).status).toBe(403);
  });

  it('applies the same validation and consent rules as the Contacts screen', async () => {
    expect((await post(writeKey, { ...valid, lawful_basis: undefined })).status).toBe(422);
    expect((await post(writeKey, { ...valid, recipient_type: 'robot' })).status).toBe(422);
    expect((await post(writeKey, { ...valid, email: 'not-an-email' })).status).toBe(422);
    expect((await contacts.POST(req('contacts', writeKey, { method: 'POST', body: 'x', headers: { 'Content-Type': 'text/plain' } }))).status).toBe(415);
    expect((await contacts.POST(req('contacts', writeKey, { method: 'POST', body: '{oops', headers: { 'Content-Type': 'application/json' } }))).status).toBe(400);

    const created = await post(writeKey, valid);
    expect(created.status).toBe(201);
    expect(await created.json()).toMatchObject({ result: 'added' });
    const again = await post(writeKey, { ...valid, company: 'Corp', lawful_basis: 'consent' });
    expect(again.status).toBe(200);
    const [row] = (await pg.query<{ tags: string[]; company: string; lawful_basis: string; source: string }>(
      `SELECT tags, company, lawful_basis, source FROM contacts WHERE email_normalized = 'new@corp.test'`)).rows;
    expect(row).toMatchObject({ company: 'Corp', lawful_basis: 'legitimate_interests', source: 'api' }); // basis never overwritten
    expect(row!.tags.sort()).toEqual(['api', 'bad-tag']);

    expect((await post(writeKey, { ...valid, email: 'gone@corp.test' })).status).toBe(409);
    const warn = await (await post(writeKey, { ...valid, email: 'solo@me.test', recipient_type: 'individual' })).json() as { warning?: string };
    expect(warn.warning).toMatch(/PECR/);
  });

  it('is audited against the business, with the key id', async () => {
    const r = (await pg.query<{ action: string; actor_user_id: string | null; metadata: { via: string } }>(
      `SELECT action, actor_user_id, metadata FROM audit_log WHERE organization_id = $1 ORDER BY id`, [a])).rows;
    expect(r.map((x) => x.action)).toEqual(['contact.create', 'contact.update', 'contact.create']);
    expect(r.every((x) => x.actor_user_id === null && x.metadata.via === 'api')).toBe(true);
  });

  it('is rate limited per key', async () => {
    let last = 0;
    for (let i = 0; i < 60 && last !== 429; i++) last = (await leads.GET(req('leads', otherKey))).status;
    expect(last).toBe(429);
    const r = await leads.GET(req('leads', otherKey));
    expect(r.headers.get('retry-after')).toMatch(/^\d+$/);
    // another key is unaffected
    expect((await leads.GET(req('leads', readKey))).status).toBe(200);
  });
});
