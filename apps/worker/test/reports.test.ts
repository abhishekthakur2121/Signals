import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { createSavedReport, createSchedule, DEFAULT_REPORT, migrate, parseScheduleInput, pgliteRunner, rowsOf, withTenant, type Db } from '@signal/db';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sendNotifications, type DispatchEnv } from '../src/dispatch';
import { createMailer } from '../src/mailer';
import { runReportSchedules } from '../src/reports';

const id = () => randomUUID();
const g = id(), a = id(), user = id(), dom = id(), mb = id();
let pg: PGlite;
let db: Db;
const SECRET = Buffer.alloc(32, 7).toString('base64');
const DAY = 86_400_000;
const NOW = new Date('2026-03-10T09:00:00Z');

beforeAll(async () => {
  pg = new PGlite();
  await migrate(pgliteRunner(pg));
  db = drizzle(pg) as unknown as Db;
  await pg.query(`INSERT INTO groups (id, name) VALUES ($1,'G')`, [g]);
  await pg.query(`INSERT INTO organizations (id, group_id, slug, name) VALUES ($1,$2,'biz-a','Acme')`, [a, g]);
  await pg.query(`INSERT INTO users (id, group_id, email, name, password_hash) VALUES ($1,$2,'ana@acme.test','Ana','x')`, [user, g]);
  await pg.query(`INSERT INTO memberships (user_id, organization_id, role) VALUES ($1,$2,'analyst')`, [user, a]);
  await pg.query(`INSERT INTO sending_domains (id, organization_id, domain) VALUES ($1,$2,'m.acme.test')`, [dom, a]);
  await pg.query(`INSERT INTO mailboxes (id, organization_id, domain_id, address, display_name, provider, daily_limit, status)
                  VALUES ($1,$2,$3,'hi@m.acme.test','Acme','smtp',500,'active')`, [mb, a, dom]);
  await pg.exec('SET ROLE signal_app');
  const ctx = { userId: user, groupId: g, orgIds: [a] };
  await withTenant(db, ctx, async (tx) => {
    const reportId = await createSavedReport(tx, { groupId: g, orgId: a, name: 'Weekly', description: null, config: DEFAULT_REPORT, userId: user });
    const input = parseScheduleInput({ frequency: 'weekly', weekday: 1, hour: 8, timezone: 'Europe/London', recipients: [user] })!;
    await createSchedule(tx, { ...input, orgId: a, reportId, userId: user }, new Date(NOW.getTime() - 8 * DAY));
  });
});
afterAll(() => pg.close());

describe('scheduled report job', () => {
  it('queues the summary once, and the notification sender delivers it in capture mode', async () => {
    const first = await runReportSchedules(db, a, 'http://app.test', NOW);
    expect(first).toMatchObject({ schedules: 1, queued: 1 });
    // Running again (next tick, or a second worker) queues nothing new.
    expect(await runReportSchedules(db, a, 'http://app.test', NOW)).toMatchObject({ queued: 0 });

    const env: DispatchEnv = { mailer: createMailer(db, { EMAIL_MODE: 'capture' }), trackOrigin: 'https://t.test', secret: SECRET, crm: { appOrigin: 'http://app.test' }, minGapMs: 0, batch: 50 };
    expect(await sendNotifications(db, a, env)).toBe(1);
    const sys = { userId: null, groupId: null, orgIds: [a] };
    const [n] = await withTenant(db, sys, async (tx) => rowsOf<{ status: string; kind: string }>(await tx.execute(sql`SELECT status, kind FROM notifications`)));
    expect(n).toEqual({ status: 'sent', kind: 'scheduled_report' });
    const caps = await withTenant(db, sys, async (tx) => rowsOf<{ to: string; subject: string }>(await tx.execute(sql`
      SELECT to_addr AS "to", subject FROM mail_captures`)));
    expect(caps).toHaveLength(1);
    expect(caps[0]).toMatchObject({ to: 'ana@acme.test' });
    expect(caps[0]!.subject).toContain('Weekly');
  });
});
