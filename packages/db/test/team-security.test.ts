import { randomBytes, randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { authenticateApiKey, generateApiKey, hitApiRateLimit, parseApiKey } from '../src/apikeys';
import { consumeRecoveryCode, generateRecoveryCodes, normalizeRecoveryCode, remainingRecoveryCodes, replaceRecoveryCodes } from '../src/mfa';
import { decryptSecret, encryptSecret, rootKeyFromEnv, SecretBoxError } from '../src/secretbox';
import { rowsOf, withTenant, type TenantContext } from '../src/tenant';
import {
  isPrivateAddress, MAX_WEBHOOK_ATTEMPTS, signWebhook, verifyWebhookSignature, webhookOutcome, webhookRetryDelayMs, webhookUrlProblem,
} from '../src/webhooks';
import { asApp, asOwner, freshDb, pgError } from './helpers';

let env: Awaited<ReturnType<typeof freshDb>>;
const group = randomUUID();
const a = randomUUID();
const b = randomUUID();
const user = randomUUID();
const other = randomUUID();
const contact = randomUUID();
const ctx = (orgIds: string[]): TenantContext => ({ userId: null, groupId: group, orgIds });

beforeAll(async () => {
  env = await freshDb();
  const { pg } = env;
  await pg.query(`INSERT INTO groups (id, name) VALUES ($1, 'G')`, [group]);
  await pg.query(`INSERT INTO organizations (id, group_id, slug, name) VALUES ($1, $3, 'biz-a', 'A'), ($2, $3, 'biz-b', 'B')`, [a, b, group]);
  await pg.query(`INSERT INTO users (id, group_id, email, name, password_hash) VALUES ($1, $3, 'u@x.test', 'U', 'x'), ($2, $3, 'o@x.test', 'O', 'x')`, [user, other, group]);
  await pg.query(`INSERT INTO memberships (user_id, organization_id, role) VALUES ($1, $2, 'owner'), ($1, $3, 'viewer')`, [user, a, b]);
  await pg.query(`INSERT INTO contacts (id, organization_id, email, email_normalized) VALUES ($1, $2, 'p@corp.test', 'p@corp.test')`, [contact, a]);
  await asApp(pg);
});
afterAll(() => env.pg.close());

describe('secret encryption (AES-256-GCM)', () => {
  const root = randomBytes(32);
  it('round-trips and binds the ciphertext to its row and purpose', () => {
    const box = encryptSecret('JBSWY3DPEHPK3PXP', 'totp', user, root);
    expect(box).toMatch(/^v1\./);
    expect(box).not.toContain('JBSWY3DPEHPK3PXP');
    expect(decryptSecret(box, 'totp', user, root)).toBe('JBSWY3DPEHPK3PXP');
    expect(encryptSecret('JBSWY3DPEHPK3PXP', 'totp', user, root)).not.toBe(box); // fresh IV every time
    expect(() => decryptSecret(box, 'totp', other, root)).toThrow(SecretBoxError);
    expect(() => decryptSecret(box, 'webhook', user, root)).toThrow(SecretBoxError);
    expect(() => decryptSecret(box, 'totp', user, randomBytes(32))).toThrow(SecretBoxError);
    const [v, iv, ct, tag] = box.split('.');
    const flipped = Buffer.from(ct!, 'base64url');
    flipped[0]! ^= 1;
    expect(() => decryptSecret([v, iv, flipped.toString('base64url'), tag].join('.'), 'totp', user, root)).toThrow(SecretBoxError);
  });
  it('requires MFA_ENCRYPTION_KEY in production and only falls back to SESSION_SECRET in development', () => {
    expect(() => rootKeyFromEnv({ NODE_ENV: 'production', SESSION_SECRET: 'x'.repeat(40) })).toThrow(/required in production/);
    expect(() => rootKeyFromEnv({ MFA_ENCRYPTION_KEY: 'c2hvcnQ=' })).toThrow(/at least 32/);
    expect(rootKeyFromEnv({ MFA_ENCRYPTION_KEY: randomBytes(32).toString('base64') })).toHaveLength(32);
    expect(rootKeyFromEnv({ NODE_ENV: 'development', SESSION_SECRET: 'dev-secret' })).toHaveLength(32);
    expect(() => rootKeyFromEnv({ NODE_ENV: 'development' })).toThrow(/MFA_ENCRYPTION_KEY/);
  });
});

describe('recovery codes', () => {
  it('are ten distinct 80-bit codes in a readable format', () => {
    const codes = generateRecoveryCodes();
    expect(codes).toHaveLength(10);
    expect(new Set(codes).size).toBe(10);
    for (const c of codes) expect(c).toMatch(/^[A-HJ-NP-Z2-9]{4}(-[A-HJ-NP-Z2-9]{4}){3}$/);
    expect(normalizeRecoveryCode(codes[0]!.toLowerCase().replace(/-/g, ' '))).toBe(codes[0]!.replace(/-/g, ''));
    expect(normalizeRecoveryCode('short')).toBeNull();
  });

  it('are stored hashed and each works exactly once', async () => {
    const codes = await withTenant(env.db, ctx([]), (tx) => replaceRecoveryCodes(tx, user));
    const stored = rowsOf<{ h: string }>(await env.db.execute(sql`SELECT encode(code_hash, 'hex') AS h FROM mfa_recovery_codes WHERE user_id = ${user}`));
    expect(stored).toHaveLength(10);
    expect(stored.some((s) => codes.some((c) => s.h.includes(Buffer.from(c).toString('hex'))))).toBe(false);

    expect(await consumeRecoveryCode(env.db, user, codes[3]!.toLowerCase())).toBe(true);
    expect(await consumeRecoveryCode(env.db, user, codes[3]!)).toBe(false);
    expect(await consumeRecoveryCode(env.db, other, codes[4]!)).toBe(false); // another user's code
    expect(await consumeRecoveryCode(env.db, user, 'AAAA-BBBB-CCCC-DDDD')).toBe(false);
    expect(await remainingRecoveryCodes(env.db, user)).toBe(9);

    const fresh = await replaceRecoveryCodes(env.db, user);
    expect(await consumeRecoveryCode(env.db, user, codes[4]!)).toBe(false); // old set is gone
    expect(await consumeRecoveryCode(env.db, user, fresh[0]!)).toBe(true);
  });
});

describe('memberships and invitations', () => {
  it('a deactivated membership no longer grants access to that business only', async () => {
    const ids = async () => {
      const [r] = rowsOf<{ ids: string[] | string }>(await env.db.execute(sql`SELECT auth_org_ids(${user}) AS ids`));
      return String(r!.ids);
    };
    expect(await ids()).toContain(a);
    await env.db.execute(sql`UPDATE memberships SET deactivated_at = now() WHERE user_id = ${user} AND organization_id = ${a}`);
    expect(await ids()).not.toContain(a);
    expect(await ids()).toContain(b);
    await env.db.execute(sql`UPDATE memberships SET deactivated_at = NULL WHERE user_id = ${user} AND organization_id = ${a}`);
    expect(await ids()).toContain(a);
  });

  it('require-2FA applies to users of that business', async () => {
    const req = async (u: string) => rowsOf<{ r: boolean }>(await env.db.execute(sql`SELECT auth_mfa_required(${u}) AS r`))[0]!.r;
    expect(await req(user)).toBe(false);
    await withTenant(env.db, ctx([b]), (tx) => tx.execute(sql`UPDATE organizations SET require_mfa = true WHERE id = ${b}`));
    expect(await req(user)).toBe(true);
    expect(await req(other)).toBe(false); // no access to b
    await withTenant(env.db, ctx([b]), (tx) => tx.execute(sql`UPDATE organizations SET require_mfa = false WHERE id = ${b}`));
  });

  it('an invitation resolves by token hash only while open, and is invisible to other businesses', async () => {
    const tok = randomBytes(32);
    const hash = (await import('node:crypto')).createHash('sha256').update(tok).digest('hex');
    await withTenant(env.db, ctx([a]), (tx) => tx.execute(sql`
      INSERT INTO user_invites (organization_id, group_id, email, role, token_hash, expires_at)
      VALUES (${a}, ${group}, 'new@x.test', 'member', decode(${hash}, 'hex'), now() + interval '72 hours')`));
    const resolve = async (h: string) => rowsOf<{ organization_id: string }>(await withTenant(env.db, ctx([]), (tx) =>
      tx.execute(sql`SELECT * FROM resolve_invite(decode(${h}, 'hex'))`)));
    expect((await resolve(hash))[0]?.organization_id).toBe(a);
    expect(await resolve('00'.repeat(32))).toHaveLength(0);
    const seenFromB = rowsOf(await withTenant(env.db, ctx([b]), (tx) => tx.execute(sql`SELECT id FROM user_invites`)));
    expect(seenFromB).toHaveLength(0);
    await withTenant(env.db, ctx([a]), (tx) => tx.execute(sql`UPDATE user_invites SET accepted_at = now() WHERE organization_id = ${a}`));
    expect(await resolve(hash)).toHaveLength(0); // one-time
  });

  it('invitation emails can be queued as notifications', async () => {
    await withTenant(env.db, ctx([a]), (tx) => tx.execute(sql`
      INSERT INTO notifications (organization_id, kind, to_email, subject, text_body, dedupe_key)
      VALUES (${a}, 'user_invite', 'new@x.test', 'Invite', 'body', 'invite:1')`));
  });
});

describe('API keys', () => {
  let key = '';
  let keyId = '';
  beforeAll(async () => {
    const k = generateApiKey();
    key = k.key;
    const [r] = rowsOf<{ id: string }>(await withTenant(env.db, ctx([a]), (tx) => tx.execute(sql`
      INSERT INTO api_keys (organization_id, name, prefix, key_hash, scope)
      VALUES (${a}, 'CRM sync', ${k.prefix}, decode(${k.hash.toString('hex')}, 'hex'), 'read') RETURNING id`)));
    keyId = r!.id;
  });

  it('have the documented format', () => {
    const { key: k, prefix } = generateApiKey();
    expect(k).toMatch(/^sig_[A-Za-z0-9]{12}_[A-Za-z0-9_-]{43}$/);
    expect(parseApiKey(k)?.prefix).toBe(prefix);
    expect(parseApiKey('Bearer nope')).toBeNull();
  });

  it('authenticate to their own business only, and never with a wrong secret', async () => {
    const p = await authenticateApiKey(env.db, key);
    expect(p).toMatchObject({ keyId, orgId: a, groupId: group, scope: 'read', orgSlug: 'biz-a' });
    const tampered = key.slice(0, -2) + (key.endsWith('AA') ? 'BB' : 'AA');
    expect(await authenticateApiKey(env.db, tampered)).toBeNull();
    expect(rowsOf(await withTenant(env.db, ctx([b]), (tx) => tx.execute(sql`SELECT id FROM api_keys`)))).toHaveLength(0);
  });

  it('are rate limited per key and record last use', async () => {
    const now = new Date('2026-12-15T10:00:30Z');
    const results = [];
    for (let i = 0; i < 4; i++) results.push(await withTenant(env.db, ctx([a]), (tx) => hitApiRateLimit(tx, { keyId, orgId: a }, 3, 60, now)));
    expect(results.map((r) => r.allowed)).toEqual([true, true, true, false]);
    expect(results[0]!.resetAt.toISOString()).toBe('2026-12-15T10:01:00.000Z');
    const next = await withTenant(env.db, ctx([a]), (tx) => hitApiRateLimit(tx, { keyId, orgId: a }, 3, 60, new Date('2026-12-15T10:01:01Z')));
    expect(next.allowed).toBe(true);
    const [k] = rowsOf<{ last_used_at: string | null }>(await withTenant(env.db, ctx([a]), (tx) => tx.execute(sql`SELECT last_used_at FROM api_keys WHERE id = ${keyId}`)));
    expect(k!.last_used_at).not.toBeNull();
  });

  it('stop working once revoked', async () => {
    await withTenant(env.db, ctx([a]), (tx) => tx.execute(sql`UPDATE api_keys SET revoked_at = now() WHERE id = ${keyId}`));
    expect(await authenticateApiKey(env.db, key)).toBeNull();
  });
});

describe('webhooks', () => {
  it('signatures verify, and fail when the body, secret or time is wrong', () => {
    const body = JSON.stringify({ id: 'e1', type: 'lead.hot' });
    const t = 1_765_000_000;
    const h = signWebhook('whsec_test', body, t);
    expect(h).toMatch(/^t=1765000000,v1=[0-9a-f]{64}$/);
    expect(verifyWebhookSignature('whsec_test', body, h, t + 10)).toBe(true);
    expect(verifyWebhookSignature('whsec_test', body + ' ', h, t)).toBe(false);
    expect(verifyWebhookSignature('whsec_other', body, h, t)).toBe(false);
    expect(verifyWebhookSignature('whsec_test', body, h, t + 301)).toBe(false); // replayed later
    expect(verifyWebhookSignature('whsec_test', body, 't=x,v1=zz', t)).toBe(false);
  });

  it('retries with exponential backoff and gives up after 8 attempts', () => {
    const delays = Array.from({ length: MAX_WEBHOOK_ATTEMPTS }, (_, i) => webhookRetryDelayMs(i + 1));
    expect(delays.slice(0, 5)).toEqual([30_000, 120_000, 480_000, 1_920_000, 7_680_000]);
    expect(delays[5]).toBe(6 * 3600_000); // capped
    expect(delays[7]).toBeNull();
    for (let i = 1; i < 6; i++) expect(delays[i]!).toBeGreaterThan(delays[i - 1]!);
    expect(webhookOutcome(204)).toBe('delivered');
    expect(webhookOutcome(503)).toBe('retry');
    expect(webhookOutcome(429)).toBe('retry');
    expect(webhookOutcome(404)).toBe('give_up');
  });

  it('refuse private and internal targets unless in development', () => {
    for (const ip of ['127.0.0.1', '10.1.2.3', '172.20.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0',
      '::1', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '224.0.0.1']) {
      expect(isPrivateAddress(ip), ip).toBe(true);
    }
    for (const ip of ['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111']) expect(isPrivateAddress(ip), ip).toBe(false);
    const prod = { allowPrivate: false };
    expect(webhookUrlProblem('https://hooks.example.com/x', prod)).toBeNull();
    expect(webhookUrlProblem('http://hooks.example.com/x', prod)).toMatch(/https/);
    expect(webhookUrlProblem('https://localhost/x', prod)).toMatch(/localhost/);
    expect(webhookUrlProblem('https://10.0.0.5/x', prod)).toMatch(/private/);
    expect(webhookUrlProblem('https://[::1]/x', prod)).not.toBeNull();
    expect(webhookUrlProblem('https://metadata.internal/x', prod)).not.toBeNull();
    expect(webhookUrlProblem('https://user:pw@hooks.example.com/x', prod)).toMatch(/password/);
    expect(webhookUrlProblem('http://localhost:4000/hook', { allowPrivate: true })).toBeNull();
    expect(webhookUrlProblem('http://example.com/hook', { allowPrivate: true })).toMatch(/https/);
  });

  it('events are queued in the same transaction, only for subscribed active endpoints of that business', async () => {
    const [ep] = rowsOf<{ id: string }>(await withTenant(env.db, ctx([a]), (tx) => tx.execute(sql`
      INSERT INTO webhook_endpoints (organization_id, url, events, secret_enc)
      VALUES (${a}, 'https://hooks.example.com/a', ARRAY['lead.created','lead.assigned','contact.unsubscribed']::text[], 'v1.x.y.z') RETURNING id`)));
    await withTenant(env.db, ctx([b]), (tx) => tx.execute(sql`
      INSERT INTO webhook_endpoints (organization_id, url, events, secret_enc)
      VALUES (${b}, 'https://hooks.example.com/b', ARRAY['lead.created']::text[], 'v1.x.y.z')`));

    await withTenant(env.db, ctx([a]), async (tx) => {
      const [owner] = rowsOf<{ id: string }>(await tx.execute(sql`
        INSERT INTO lead_owners (organization_id, name, email) VALUES (${a}, 'Jonathan', 'j@a.test') RETURNING id`));
      const [lead] = rowsOf<{ id: string }>(await tx.execute(sql`
        INSERT INTO leads (organization_id, contact_id, source) VALUES (${a}, ${contact}, 'outbound') RETURNING id`));
      // still warming up: no event yet
      await tx.execute(sql`UPDATE leads SET score = 30, status = 'new', owner_id = ${owner!.id} WHERE id = ${lead!.id}`);
      await tx.execute(sql`UPDATE leads SET score = 90 WHERE id = ${lead!.id}`); // hot, but not subscribed
      await tx.execute(sql`UPDATE contacts SET status = 'unsubscribed' WHERE id = ${contact}`);
    });

    const rows = rowsOf<{ event_type: string; endpoint_id: string; payload: { type: string; business: { slug: string }; data: { contact?: { email: string } } } }>(
      await withTenant(env.db, ctx([a]), (tx) => tx.execute(sql`SELECT event_type, endpoint_id, payload FROM webhook_deliveries ORDER BY created_at, event_type`)));
    expect(rows.map((r) => r.event_type).sort()).toEqual(['contact.unsubscribed', 'lead.assigned', 'lead.created']);
    expect(rows.every((r) => r.endpoint_id === ep!.id)).toBe(true);
    expect(rows[0]!.payload.business.slug).toBe('biz-a');
    expect(rows.find((r) => r.event_type === 'lead.created')!.payload.data.contact!.email).toBe('p@corp.test');
    // business B saw nothing
    expect(rowsOf(await withTenant(env.db, ctx([b]), (tx) => tx.execute(sql`SELECT id FROM webhook_deliveries`)))).toHaveLength(0);
  });

  it('endpoints only accept known events and https/http URLs', async () => {
    expect(await pgError(withTenant(env.db, ctx([a]), (tx) => tx.execute(sql`
      INSERT INTO webhook_endpoints (organization_id, url, events, secret_enc)
      VALUES (${a}, 'https://x.example', ARRAY['lead.deleted']::text[], 'v1')`)))).toMatch(/check constraint/);
    expect(await pgError(withTenant(env.db, ctx([a]), (tx) => tx.execute(sql`
      INSERT INTO webhook_endpoints (organization_id, url, events, secret_enc)
      VALUES (${a}, 'file:///etc/passwd', ARRAY['lead.hot']::text[], 'v1')`)))).toMatch(/check constraint/);
  });

  it('the app role cannot emit events for arbitrary businesses directly', async () => {
    expect(await pgError(env.db.execute(sql`SELECT emit_webhook_event(${b}, 'lead.created', '{}'::jsonb)`))).toMatch(/permission denied/);
    await asOwner(env.pg);
    await asApp(env.pg);
  });
});
