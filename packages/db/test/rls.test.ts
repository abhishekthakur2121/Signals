import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { contacts, organizations } from '../src/schema';
import { rowsOf, withTenant, type TenantContext } from '../src/tenant';
import { asApp, asOwner, freshDb, pgError } from './helpers';

let env: Awaited<ReturnType<typeof freshDb>>;
const group = randomUUID();
const otherGroup = randomUUID();
const aivaco = randomUUID();
const gempro = randomUUID();
const foreign = randomUUID();
const admin = randomUUID();
const bizUser = randomUUID();

beforeAll(async () => {
  env = await freshDb();
  const { pg } = env;
  await pg.query(`INSERT INTO groups (id, name) VALUES ($1, 'Gempro / AiVACO'), ($2, 'Other')`, [group, otherGroup]);
  await pg.query(
    `INSERT INTO organizations (id, group_id, slug, name) VALUES
       ($1, $4, 'aivaco', 'AiVACO'), ($2, $4, 'gempro', 'Gempro'), ($3, $5, 'foreign', 'Foreign')`,
    [aivaco, gempro, foreign, group, otherGroup],
  );
  await pg.query(
    `INSERT INTO users (id, group_id, email, name, password_hash, group_role) VALUES
       ($1, $3, 'admin@x.test', 'Admin', 'x', 'group_admin'),
       ($2, $3, 'biz@x.test', 'Biz', 'x', NULL)`,
    [admin, bizUser, group],
  );
  await pg.query(`INSERT INTO memberships (user_id, organization_id, role) VALUES ($1, $2, 'analyst')`, [bizUser, aivaco]);
  await pg.query(
    `INSERT INTO contacts (organization_id, email, email_normalized) VALUES
       ($1, 'a@a.test', 'a@a.test'), ($2, 'g@g.test', 'g@g.test'), ($3, 'f@f.test', 'f@f.test')`,
    [aivaco, gempro, foreign],
  );
  await asApp(pg);
});

afterAll(async () => {
  await env.pg.close();
});

const ctx = (orgIds: string[], userId: string | null = null): TenantContext => ({ userId, groupId: group, orgIds });

describe('row level security', () => {
  it('the application role is not a superuser and cannot bypass RLS', async () => {
    const r = await env.pg.query<{ rolsuper: boolean; rolbypassrls: boolean }>(
      `SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`,
    );
    expect(r.rows[0]).toEqual({ rolsuper: false, rolbypassrls: false });
  });

  it('without a tenant context, tenant tables return nothing', async () => {
    const r = await env.db.select().from(contacts);
    expect(r).toHaveLength(0);
  });

  it('a business context sees only its own contacts', async () => {
    const rows = await withTenant(env.db, ctx([aivaco]), (tx) => tx.select().from(contacts));
    expect(rows.map((r) => r.email)).toEqual(['a@a.test']);
  });

  it('a filter on another business id still returns nothing (RLS, not the WHERE clause)', async () => {
    const rows = await withTenant(env.db, ctx([aivaco]), (tx) =>
      tx.execute(sql`SELECT email FROM contacts WHERE organization_id = ${gempro}`),
    );
    expect(rowsOf(rows)).toHaveLength(0);
  });

  it('cannot insert into a business outside the context', async () => {
    const err = await pgError(
      withTenant(env.db, ctx([aivaco]), (tx) =>
        tx.insert(contacts).values({ organizationId: gempro, email: 'x@x.test', emailNormalized: 'x@x.test' }),
      ),
    );
    expect(err).toMatch(/row-level security/i);
  });

  it('cannot move a row into another business with UPDATE', async () => {
    const err = await pgError(
      withTenant(env.db, ctx([aivaco]), (tx) => tx.update(contacts).set({ organizationId: gempro })),
    );
    expect(err).toMatch(/row-level security|foreign key/i);
  });

  it('auth_org_ids gives group admins every business in their group only', async () => {
    const r = await env.pg.query<{ ids: string[] }>(`SELECT auth_org_ids($1) AS ids`, [admin]);
    expect(new Set(r.rows[0]!.ids)).toEqual(new Set([aivaco, gempro]));
  });

  it('auth_org_ids gives business users only their memberships', async () => {
    const r = await env.pg.query<{ ids: string[] }>(`SELECT auth_org_ids($1) AS ids`, [bizUser]);
    expect(r.rows[0]!.ids).toEqual([aivaco]);
  });

  it('organizations are only visible within the context', async () => {
    const rows = await withTenant(env.db, ctx([gempro]), (tx) => tx.select().from(organizations));
    expect(rows.map((o) => o.slug)).toEqual(['gempro']);
  });

  it('audit log is append-only for the application role', async () => {
    await withTenant(env.db, ctx([aivaco], admin), (tx) =>
      tx.execute(sql`INSERT INTO audit_log (group_id, organization_id, actor_user_id, action)
                     VALUES (${group}, ${aivaco}, ${admin}, 'test')`),
    );
    const err = await pgError(
      withTenant(env.db, ctx([aivaco], admin), (tx) => tx.execute(sql`DELETE FROM audit_log`)),
    );
    expect(err).toMatch(/permission denied/i);
  });

  it('raw tracking events cannot be edited by the application role', async () => {
    const err = await pgError(
      withTenant(env.db, ctx([aivaco]), (tx) => tx.execute(sql`UPDATE raw_events SET user_agent = 'x'`)),
    );
    expect(err).toMatch(/permission denied/i);
  });

  it('rejects malformed ids before touching the database', async () => {
    await expect(withTenant(env.db, ctx(["x') OR true --"]), async () => 1)).rejects.toThrow(/Invalid/);
  });

  it('owner still sees all rows (sanity check of the test setup)', async () => {
    await asOwner(env.pg);
    const r = await env.pg.query(`SELECT 1 FROM contacts`);
    expect(r.rows).toHaveLength(3);
    await asApp(env.pg);
  });
});
