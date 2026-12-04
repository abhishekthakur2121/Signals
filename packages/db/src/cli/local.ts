// Local development database without Docker: a persistent PGlite (Postgres compiled to WASM)
// exposed over the Postgres wire protocol on 127.0.0.1:5432. Applies migrations and seeds on
// first run. Single connection only: run the web app with PGLITE=1. For anything beyond local
// UI work, use real PostgreSQL (docker compose up).
import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import { hash } from '@node-rs/argon2';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from '../migrate';
import { pgliteRunner } from '../runners';
import * as schema from '../schema';
import { seed } from '../seed';
import type { Db } from '../tenant';
import { ARGON2_OPTS } from './argon';

const dir = join(process.cwd(), '..', '..', '.pgdata');
mkdirSync(dir, { recursive: true });
const pg = new PGlite(dir);
const run = pgliteRunner(pg);
const applied = await migrate(run);
if (applied.length) console.log(`applied migrations: ${applied.join(', ')}`);

const [{ n } = { n: 0 }] = await run.query<{ n: number }>('SELECT count(*)::int AS n FROM groups');
if (n === 0) {
  const password = process.env.SEED_PASSWORD || randomBytes(12).toString('base64url');
  const db = drizzle(pg, { schema }) as unknown as Db;
  const r = await seed(run, db, { passwordHash: await hash(password, ARGON2_OPTS) });
  console.log(`seeded. Sign in as ${r.adminEmail} (group admin) or ${r.businessUserEmail} (AiVACO + Gempro).`);
  if (!process.env.SEED_PASSWORD) console.log(`generated password (shown once): ${password}`);
}

const port = Number(process.env.PGLITE_PORT ?? 5432);
const server = new PGLiteSocketServer({ db: pg, port, host: '127.0.0.1' });
await server.start();
console.log(`PGlite listening on 127.0.0.1:${port}  (DATABASE_URL=postgres://postgres@127.0.0.1:${port}/postgres, PGLITE=1)`);
const stop = async () => {
  await server.stop();
  await pg.close();
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
