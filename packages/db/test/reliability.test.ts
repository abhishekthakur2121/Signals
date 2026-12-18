import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { checkDb, pingRedis, readiness } from '../src/health';
import { createLogger, maskEmail, redact, requestIdFrom, scrub } from '../src/log';
import { countFailed, listDeadOutbox, listFailedMessages, retryMessages, retryOutbox } from '../src/retry';
import { rowsOf, withTenant } from '../src/tenant';
import { sql } from 'drizzle-orm';
import { asApp, freshDb } from './helpers';

describe('logger', () => {
  const capture = (level = 'debug', format = 'json') => {
    const lines: string[] = [];
    const log = createLogger({ name: 't', level, format, write: (l) => lines.push(l), now: () => new Date('2026-01-01T00:00:00Z') });
    return { log, lines };
  };

  it('writes one JSON object per line with level, name and fields', () => {
    const { log, lines } = capture();
    log.child({ requestId: 'req-12345678' }).info('hello', { n: 3 });
    expect(JSON.parse(lines[0]!)).toEqual({ time: '2026-01-01T00:00:00.000Z', level: 'info', name: 't', requestId: 'req-12345678', msg: 'hello', n: 3 });
  });

  it('respects LOG_LEVEL', () => {
    const { log, lines } = capture('warn');
    log.debug('a'); log.info('b'); log.warn('c'); log.error('d');
    expect(lines.map((l) => JSON.parse(l).msg)).toEqual(['c', 'd']);
    const silent = capture('silent');
    silent.log.error('x');
    expect(silent.lines).toHaveLength(0);
  });

  it('never logs bodies, passwords, tokens or full email addresses', () => {
    const { log, lines } = capture();
    log.info('sent to pat.smith@corp.test', {
      to: 'pat.smith@corp.test', password: 'hunter2', token: 'abc', html_body: '<p>secret</p>', text: 'Dear Pat',
      smtpUrl: 'smtp://u:p@host', nested: { authorization: 'Bearer x', list: ['jo@a.test'] },
      err: new Error('550 kim@corp.test unknown via smtp://user:pw@relay.test:587'),
    });
    const out = lines[0]!;
    for (const leak of ['pat.smith@', 'hunter2', '"abc"', 'secret', 'Dear Pat', 'u:p@', 'Bearer', 'jo@a.test', 'kim@corp', 'user:pw']) {
      expect(out).not.toContain(leak);
    }
    expect(out).toContain('p***@corp.test');
    expect(out).toContain('smtp://***@relay.test');
  });

  it('pretty format is human readable', () => {
    const { log, lines } = capture('info', 'pretty');
    log.info('ready', { port: 1 });
    expect(lines[0]).toMatch(/INFO.*\[t\] ready.*port=1/);
  });

  it('helpers', () => {
    expect(maskEmail('a@b.co')).toBe('a***@b.co');
    expect(scrub('postgres://app:pw@db:5432/x')).toBe('postgres://***@db:5432/x');
    expect(redact({ sessionId: 'x', ok: 1 })).toEqual({ sessionId: '[redacted]', ok: 1 });
    expect(requestIdFrom('abc-12345678')).toBe('abc-12345678');
    expect(requestIdFrom('bad id with spaces')).toMatch(/^[0-9a-f-]{36}$/);
    expect(requestIdFrom(undefined)).toMatch(/^[0-9a-f-]{36}$/);
  });
});

describe('health checks', () => {
  let fake: Server;
  let port = 0;
  let password = '';
  beforeAll(async () => {
    // Minimal RESP server: optional AUTH, then PING -> PONG.
    fake = createServer((s) => {
      let authed = password === '';
      let buf = '';
      s.on('data', (d) => {
        buf += d.toString();
        const lines = buf.split('\r\n');
        buf = lines.pop() ?? '';
        // Each command: *N, then N pairs of $len / value.
        for (let i = 0; i < lines.length; i++) {
          if (!lines[i]!.startsWith('*')) continue;
          const n = Number(lines[i]!.slice(1));
          const args = Array.from({ length: n }, (_, k) => lines[i + 2 + k * 2]!);
          i += n * 2;
          if (args[0] === 'AUTH') { authed = args[args.length - 1] === password; s.write(authed ? '+OK\r\n' : '-WRONGPASS\r\n'); }
          else if (args[0] === 'PING') s.write(authed ? '+PONG\r\n' : '-NOAUTH\r\n');
        }
      });
    });
    await new Promise<void>((r) => fake.listen(0, '127.0.0.1', () => r()));
    port = (fake.address() as { port: number }).port;
  });
  afterAll(() => new Promise<void>((r) => fake.close(() => r())));

  it('redis: not configured, ok, wrong password, unreachable', async () => {
    expect(await pingRedis(undefined)).toBe('not_configured');
    expect(await pingRedis(`redis://127.0.0.1:${port}`)).toBe('ok');
    password = 'pw';
    expect(await pingRedis(`redis://:pw@127.0.0.1:${port}`)).toBe('ok');
    expect(await pingRedis(`redis://:nope@127.0.0.1:${port}`)).toBe('fail');
    password = '';
    expect(await pingRedis('redis://127.0.0.1:1', 500)).toBe('fail');
    expect(await pingRedis('http://x')).toBe('fail');
  });

  it('database select 1, and the readiness summary', async () => {
    const { pg, db } = await freshDb();
    expect(await checkDb(db)).toBe('ok');
    await pg.close();
    expect(await checkDb(db)).toBe('fail');
    expect(readiness({ db: 'ok', redis: 'not_configured' })).toEqual({ status: 'ok', checks: { db: 'ok', redis: 'not_configured' } });
    expect(readiness({ db: 'fail', redis: 'ok' }).status).toBe('fail');
  });
});

describe('failed sends: list and retry', () => {
  let env: Awaited<ReturnType<typeof freshDb>>;
  const id = () => randomUUID();
  const g = id(), a = id(), b = id(), dom = id(), mb = id(), camp = id(), cancelled = id(), c1 = id(), c2 = id();
  const failed = id(), unknown = id(), bounced = id(), inCancelled = id(), ok = id(), otherOrg = id(), cb = id();
  const ctxA = { userId: null, groupId: g, orgIds: [a] };
  const q = (s: string, p: unknown[] = []) => env.pg.query(s, p);

  beforeAll(async () => {
    env = await freshDb();
    await q(`INSERT INTO groups (id, name) VALUES ($1,'G')`, [g]);
    await q(`INSERT INTO organizations (id, group_id, slug, name) VALUES ($1,$3,'biz-a','A'), ($2,$3,'biz-b','B')`, [a, b, g]);
    await q(`INSERT INTO sending_domains (id, organization_id, domain) VALUES ($1,$2,'m.a.test')`, [dom, a]);
    await q(`INSERT INTO mailboxes (id, organization_id, domain_id, address, display_name, provider) VALUES ($1,$2,$3,'x@m.a.test','X','smtp')`, [mb, a, dom]);
    await q(`INSERT INTO campaigns (id, organization_id, name, status, mailbox_id, started_at, completed_at) VALUES
      ($1,$3,'Done','completed',$4, now() - interval '1 day', now()), ($2,$3,'Stopped','cancelled',$4, now() - interval '1 day', NULL)`, [camp, cancelled, a, mb]);
    await q(`INSERT INTO contacts (id, organization_id, email, email_normalized, recipient_type, lawful_basis) VALUES
      ($1,$3,'pat@corp.test','pat@corp.test','corporate','legitimate_interests'), ($2,$3,'kim@corp.test','kim@corp.test','corporate','legitimate_interests')`, [c1, c2, a]);
    await q(`INSERT INTO contacts (id, organization_id, email, email_normalized, recipient_type, lawful_basis) VALUES ($1,$2,'b@b.test','b@b.test','corporate','legitimate_interests')`, [cb, b]);
    await q(`INSERT INTO messages (id, organization_id, campaign_id, contact_id, mailbox_id, idempotency_key, message_id_header, status, attempts, last_error, bounce_type, claim_token) VALUES
      ($1,$6,$7,$9,$11,'f1','<f1@x>','failed',3,'421 try later',NULL,gen_random_uuid()),
      ($2,$6,$7,$10,$11,'f2','<f2@x>','unknown',1,'No confirmation',NULL,gen_random_uuid()),
      ($3,$6,$7,$9,$11,'f3','<f3@x>','failed',1,'550 no such user','hard',NULL),
      ($4,$6,$8,$10,$11,'f4','<f4@x>','failed',3,'timeout',NULL,NULL),
      ($5,$6,$7,$10,$11,'f5','<f5@x>','accepted',1,NULL,NULL,NULL)`, [failed, unknown, bounced, inCancelled, ok, a, camp, cancelled, c1, c2, mb]);
    await q(`INSERT INTO messages (id, organization_id, contact_id, idempotency_key, message_id_header, status, last_error) VALUES ($1,$2,$3,'b1','<b1@x>','failed','x')`, [otherOrg, b, cb]);
    await q(`INSERT INTO outbox (organization_id, topic, payload, attempts, last_error, relayed_at) VALUES
      ($1,'event.classify','{}',5,'boom',now()), ($1,'campaign.rollup','{}',0,NULL,now()), ($1,'campaign.rollup','{}',0,NULL,NULL)`, [a]);
    await asApp(env.pg);
  });
  afterAll(() => env.pg.close());

  it('lists failed and unknown emails, marking what can be retried', async () => {
    const rows = await withTenant(env.db, ctxA, (tx) => listFailedMessages(tx, a));
    expect(rows.map((r) => r.id).sort()).toEqual([failed, unknown, bounced, inCancelled].sort());
    const by = Object.fromEntries(rows.map((r) => [r.id, r.retryable]));
    expect(by).toEqual({ [failed]: true, [unknown]: true, [bounced]: false, [inCancelled]: false });
    expect(await withTenant(env.db, ctxA, (tx) => countFailed(tx, a))).toEqual({ messages: 4, outbox: 1 });
  });

  it('retry re-queues only retryable messages of this business, clears the claim and reopens a finished campaign', async () => {
    const r = await withTenant(env.db, ctxA, (tx) => retryMessages(tx, a, [failed, bounced, inCancelled, ok, otherOrg]));
    expect(r.requeued).toEqual([failed]);
    expect(r.skipped).toBe(4);
    const [m] = await withTenant(env.db, ctxA, async (tx) => rowsOf<{ status: string; attempts: number; claim_token: string | null; retry_count: number; message_id_header: string }>(await tx.execute(sql`
      SELECT status, attempts, claim_token, retry_count, message_id_header FROM messages WHERE id = ${failed}`)));
    expect(m).toEqual({ status: 'queued', attempts: 0, claim_token: null, retry_count: 1, message_id_header: '<f1@x>' });
    const [c] = await withTenant(env.db, ctxA, async (tx) => rowsOf<{ status: string }>(await tx.execute(sql`SELECT status FROM campaigns WHERE id = ${camp}`)));
    expect(c?.status).toBe('sending');
  });

  it('retry all takes the rest; a second retry is a no-op', async () => {
    const r = await withTenant(env.db, ctxA, (tx) => retryMessages(tx, a, 'all'));
    expect(r.requeued).toEqual([unknown]);
    expect((await withTenant(env.db, ctxA, (tx) => retryMessages(tx, a, 'all'))).requeued).toEqual([]);
    const [cc] = await withTenant(env.db, ctxA, async (tx) => rowsOf<{ status: string }>(await tx.execute(sql`SELECT status FROM campaigns WHERE id = ${cancelled}`)));
    expect(cc?.status).toBe('cancelled');
  });

  it('dead outbox jobs are listed and re-run', async () => {
    const dead = await withTenant(env.db, ctxA, (tx) => listDeadOutbox(tx, a));
    expect(dead).toHaveLength(1);
    expect(dead[0]).toMatchObject({ topic: 'event.classify', attempts: 5, last_error: 'boom' });
    const r = await withTenant(env.db, ctxA, (tx) => retryOutbox(tx, a, [dead[0]!.id, 'nope']));
    expect(r.requeued).toEqual([dead[0]!.id]);
    expect(await withTenant(env.db, ctxA, (tx) => listDeadOutbox(tx, a))).toHaveLength(0);
  });
});
