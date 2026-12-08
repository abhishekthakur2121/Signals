import { randomBytes } from 'node:crypto';
import { hash } from '@node-rs/argon2';
import { drizzle } from 'drizzle-orm/postgres-js';
import { acceptDates } from '../client';
import postgres from 'postgres';
import { postgresRunner } from '../runners';
import * as schema from '../schema';
import { seed } from '../seed';
import type { Db } from '../tenant';
import { ARGON2_OPTS } from './argon';

const url = process.env.DATABASE_OWNER_URL;
if (!url) throw new Error('DATABASE_OWNER_URL is required');
if (process.env.NODE_ENV === 'production') throw new Error('Refusing to seed in production');
const client = postgres(url, { max: 1, onnotice: () => {} });
try {
  const run = postgresRunner(client);
  const [{ n } = { n: 0 }] = await run.query<{ n: number }>('SELECT count(*)::int AS n FROM groups');
  if (n > 0) {
    console.log('database already has data; not seeding');
  } else {
    const password = process.env.SEED_PASSWORD || randomBytes(12).toString('base64url');
    const db = drizzle(client, { schema }) as unknown as Db;
    acceptDates(client);
    const r = await seed(run, db, { passwordHash: await hash(password, ARGON2_OPTS) });
    console.log(`seeded. Sign in as ${r.adminEmail} (group admin) or ${r.businessUserEmail} (AiVACO + Gempro).`);
    if (!process.env.SEED_PASSWORD) console.log(`generated password (shown once): ${password}`);
  }
} finally {
  await client.end();
}
