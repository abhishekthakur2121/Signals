import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'migrations');

export interface SqlRunner {
  /** Run a multi-statement SQL script with no parameters. */
  exec(script: string): Promise<void>;
  /** Run one parameterised query. */
  query<R = Record<string, unknown>>(text: string, params?: unknown[]): Promise<R[]>;
}

export function listMigrations(): { name: string; sql: string }[] {
  return readdirSync(MIGRATIONS_DIR)
    .filter((f) => /^\d{4}_[a-z0-9_]+\.sql$/.test(f))
    .sort()
    .map((name) => ({ name, sql: readFileSync(join(MIGRATIONS_DIR, name), 'utf8') }));
}

/** Applies pending migrations in order, each in its own transaction. Run as the schema owner. */
export async function migrate(run: SqlRunner, opts: { appPassword?: string } = {}): Promise<string[]> {
  await run.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
  const done = new Set(
    (await run.query<{ name: string }>('SELECT name FROM schema_migrations')).map((r) => r.name),
  );
  const applied: string[] = [];
  for (const m of listMigrations()) {
    if (done.has(m.name)) continue;
    await run.exec(`BEGIN;\n${m.sql}\n;INSERT INTO schema_migrations (name) VALUES ('${m.name}');\nCOMMIT;`);
    applied.push(m.name);
  }
  if (opts.appPassword) {
    // Password goes through a bound parameter and format(%L), never string concatenation.
    await run.query(`SELECT set_config('signal.app_password', $1, false)`, [opts.appPassword]);
    await run.exec(`DO $$ BEGIN
      EXECUTE format('ALTER ROLE signal_app PASSWORD %L', current_setting('signal.app_password'));
    END $$; SELECT set_config('signal.app_password', '', false);`);
  }
  return applied;
}
