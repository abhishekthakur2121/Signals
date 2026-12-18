import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { migrate, pgliteRunner, retryMessages, rowsOf, withTenant, type Db } from '@signal/db';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { claimMessage, newClaimToken, recoverStuckClaims, stableMessageId } from '../src/claim';
import { dispatchOrg, sendNotifications, type DispatchEnv } from '../src/dispatch';
import { createMailer, type Mailer, type OutMail } from '../src/mailer';

/**
 * No double sends. PGlite has a single connection, so "concurrent" workers here interleave at
 * transaction boundaries (each worker's claim, send and record are separate transactions, exactly as
 * in production). The claim itself is one conditional UPDATE, atomic on real PostgreSQL too.
 */

const id = () => randomUUID();
const g = id(), a = id(), dom = id(), mb = id(), tpl = id(), camp = id(), contact = id();
const SECRET = Buffer.alloc(32, 7).toString('base64');
const ctx = { userId: null, groupId: g, orgIds: [a] };
let pg: PGlite;
let db: Db;
let n = 0;

const inA = <T>(fn: Parameters<typeof withTenant<T>>[2]) => withTenant(db, ctx, fn);
async function queue(count: number): Promise<string[]> {
  const ids = Array.from({ length: count }, id);
  await inA(async (tx) => {
    for (const m of ids) {
      const k = `c${n++}`;
      await tx.execute(sql`
        INSERT INTO messages (id, organization_id, campaign_id, contact_id, mailbox_id, idempotency_key, message_id_header, status)
        VALUES (${m}, ${a}, ${camp}, ${contact}, ${mb}, ${k}, ${`<${k}@m.a.test>`}, 'queued')`);
    }
  });
  return ids;
}
const statusOf = async (m: string) => (await inA(async (tx) => rowsOf<{ status: string; claim_token: string | null; handed_off_at: string | null; attempts: number; sent_via: string | null }>(
  await tx.execute(sql`SELECT status, claim_token, handed_off_at, attempts, sent_via FROM messages WHERE id = ${m}`))))[0]!;

/** Records every hand-off to the "mail server", then stores it like capture mode. */
function countingMailer(gate?: Promise<void>, onSend?: () => void) {
  const sent: OutMail[] = [];
  const capture = createMailer(db, { EMAIL_MODE: 'capture' });
  const mailer: Mailer = {
    ...capture,
    async send(m) {
      sent.push(m);
      onSend?.();
      if (gate) await gate;
      return capture.send(m);
    },
  };
  return { mailer, sent };
}
const envWith = (mailer: Mailer, extra: Partial<DispatchEnv> = {}): DispatchEnv => ({
  mailer, trackOrigin: 'https://t.test', secret: SECRET, crm: { appOrigin: 'http://app.test' }, minGapMs: 0, batch: 50, ...extra,
});

beforeAll(async () => {
  pg = new PGlite();
  await migrate(pgliteRunner(pg));
  db = drizzle(pg) as unknown as Db;
  const q = (s: string, p: unknown[] = []) => pg.query(s, p);
  await q(`INSERT INTO groups (id, name) VALUES ($1,'G')`, [g]);
  await q(`INSERT INTO organizations (id, group_id, slug, name) VALUES ($1,$2,'biz-a','A')`, [a, g]);
  await q(`INSERT INTO sending_domains (id, organization_id, domain) VALUES ($1,$2,'m.a.test')`, [dom, a]);
  await q(`INSERT INTO mailboxes (id, organization_id, domain_id, address, display_name, provider, daily_limit) VALUES ($1,$2,$3,'jon@m.a.test','Jonathan','smtp',1000)`, [mb, a, dom]);
  await q(`INSERT INTO templates (id, organization_id, name, subject, format, text_body) VALUES ($1,$2,'T','Hi','text','Hello')`, [tpl, a]);
  await q(`INSERT INTO campaigns (id, organization_id, name, status, mailbox_id, template_id, started_at) VALUES ($1,$2,'C','sending',$3,$4, now())`, [camp, a, mb, tpl]);
  await q(`INSERT INTO contacts (id, organization_id, email, email_normalized, first_name, recipient_type, lawful_basis, status)
           VALUES ($1,$2,'pat@corp.test','pat@corp.test','Pat','corporate','legitimate_interests','active')`, [contact, a]);
  await pg.exec('SET ROLE signal_app');
});
afterAll(() => pg.close());
beforeEach(async () => {
  // Each test starts with an empty queue.
  await inA((tx) => tx.execute(sql`UPDATE messages SET status = 'blocked', blocked_reason = 'test reset' WHERE status IN ('queued', 'dispatching', 'unknown', 'failed')`));
});

describe('no double sends', () => {
  it('of many workers racing to claim one message, exactly one wins', async () => {
    const [m] = await queue(1);
    const wins = await Promise.all(Array.from({ length: 10 }, () => inA((tx) => claimMessage(tx, a, m!, newClaimToken()))));
    expect(wins.filter(Boolean)).toHaveLength(1);
    expect((await statusOf(m!)).status).toBe('dispatching');
    // A claimed (or sent) message cannot be claimed again.
    expect(await inA((tx) => claimMessage(tx, a, m!, newClaimToken()))).toBe(false);
  });

  it('several workers dispatching at once send every message exactly once', async () => {
    const ids = await queue(12);
    const { mailer, sent } = countingMailer();
    const runs = await Promise.all(Array.from({ length: 4 }, () => dispatchOrg(db, a, envWith(mailer))));
    expect(runs.reduce((s, r) => s + r.sent, 0)).toBe(12);
    const perMessage = new Map<string, number>();
    for (const m of sent) perMessage.set(m.messageId!, (perMessage.get(m.messageId!) ?? 0) + 1);
    expect([...perMessage.keys()].sort()).toEqual([...ids].sort());
    expect([...perMessage.values()].every((c) => c === 1)).toBe(true);
    const captured = await inA(async (tx) => rowsOf<{ n: number }>(await tx.execute(sql`
      SELECT count(*)::int AS n FROM mail_captures WHERE message_id = ANY (${`{${ids.join(',')}}`}::uuid[])`)));
    expect(captured[0]?.n).toBe(12);
    for (const m of ids) expect((await statusOf(m)).status).toBe('accepted');
    // Nothing left to send: another pass sends nothing.
    await dispatchOrg(db, a, envWith(mailer));
    expect(sent).toHaveLength(12);
  });

  it('a worker whose claim was taken away cannot record a result, and a retried email keeps its Message-ID', async () => {
    const [m] = await queue(1);
    let release!: () => void;
    let handedOff!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const reached = new Promise<void>((r) => { handedOff = r; });
    const slow = countingMailer(gate, () => handedOff());
    // Worker A hands the message to a slow mail server and hangs there.
    const workerA = dispatchOrg(db, a, envWith(slow.mailer));
    await reached;
    expect((await statusOf(m!)).handed_off_at).not.toBeNull();

    // Meanwhile A is presumed dead: recovery marks it unknown (it may have been sent), never re-queues it.
    const rec = await inA((tx) => recoverStuckClaims(tx, a, new Date(Date.now() + 3600_000), 60_000));
    expect(rec).toMatchObject({ requeued: 0, unknown: 1 });
    expect((await statusOf(m!)).status).toBe('unknown');
    // Nothing sends an unknown message on its own.
    const idle = countingMailer();
    await dispatchOrg(db, a, envWith(idle.mailer));
    expect(idle.sent).toHaveLength(0);

    // Someone presses Retry; worker B sends it.
    expect((await inA((tx) => retryMessages(tx, a, [m!]))).requeued).toEqual([m]);
    const b = countingMailer();
    expect((await dispatchOrg(db, a, envWith(b.mailer))).sent).toBe(1);

    // A finally gets its answer, but no longer holds the claim: B's result stands.
    release();
    expect((await workerA).sent).toBe(0);
    expect((await statusOf(m!)).status).toBe('accepted');
    // Both attempts carried the same Message-ID, so the receiving side sees one email.
    expect(slow.sent[0]?.messageIdHeader).toBeTruthy();
    expect(b.sent[0]?.messageIdHeader).toBe(slow.sent[0]?.messageIdHeader);
  });

  it('stuck claims: never handed off -> re-queued; handed off -> unknown, or accepted if the test inbox has it', async () => {
    const [never, maybe, captured] = await queue(3);
    const tok = newClaimToken();
    const old = new Date(Date.now() - 3600_000);
    await inA(async (tx) => {
      for (const m of [never!, maybe!, captured!]) await claimMessage(tx, a, m, tok, old);
      await tx.execute(sql`UPDATE messages SET handed_off_at = ${old} WHERE id IN (${maybe!}, ${captured!})`);
      await tx.execute(sql`INSERT INTO mail_captures (organization_id, message_id, from_addr, to_addr, subject) VALUES (${a}, ${captured!}, 'x', 'y', 'z')`);
    });
    // Not yet timed out: untouched.
    expect(await inA((tx) => recoverStuckClaims(tx, a, new Date(), 2 * 3600_000))).toEqual({ requeued: 0, reconciled: 0, unknown: 0 });
    expect(await inA((tx) => recoverStuckClaims(tx, a, new Date(), 15 * 60_000))).toEqual({ requeued: 1, reconciled: 1, unknown: 1 });
    expect(await statusOf(never!)).toMatchObject({ status: 'queued', claim_token: null });
    expect((await statusOf(maybe!)).status).toBe('unknown');
    expect(await statusOf(captured!)).toMatchObject({ status: 'accepted', sent_via: 'capture' });
    // The re-queued one is sent normally, once.
    const { mailer, sent } = countingMailer();
    await dispatchOrg(db, a, envWith(mailer));
    expect(sent.map((s) => s.messageId)).toEqual([never]);
  });

  it('on shutdown, claims not yet handed to the mail server are given back', async () => {
    const ids = await queue(3);
    let stop = false;
    const { mailer, sent } = countingMailer(undefined, () => { stop = true; });
    const s = await dispatchOrg(db, a, envWith(mailer, { shouldStop: () => stop }));
    expect(s.sent).toBe(1);
    const states = await Promise.all(ids.map(statusOf));
    expect(states.filter((x) => x.status === 'accepted')).toHaveLength(1);
    expect(states.filter((x) => x.status === 'queued' && x.claim_token === null && x.attempts === 0)).toHaveLength(2);
    expect(sent).toHaveLength(1);
  });

  it('owner alerts carry a Message-ID that is the same on every attempt', async () => {
    expect(stableMessageId('n', 'abc', 'Jon@M.A.test')).toBe('<n.abc@m.a.test>');
    expect(stableMessageId('n', 'abc', 'nonsense')).toBe('<n.abc@signal.invalid>');
    await inA((tx) => tx.execute(sql`
      INSERT INTO notifications (organization_id, kind, to_email, subject, text_body, dedupe_key) VALUES (${a}, 'lead_assigned', 'jo@corp.test', 'New lead', 'x', 'claim-n1')`));
    const { mailer, sent } = countingMailer();
    expect(await sendNotifications(db, a, envWith(mailer))).toBe(1);
    expect(sent[0]?.messageIdHeader).toBe(stableMessageId('n', sent[0]!.notificationId!, 'jon@m.a.test'));
  });
});
