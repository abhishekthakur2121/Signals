import postgres from 'postgres';
import { migrate } from '../migrate';
import { postgresRunner } from '../runners';

const url = process.env.DATABASE_OWNER_URL;
if (!url) throw new Error('DATABASE_OWNER_URL is required (schema owner, not the app role)');
const client = postgres(url, { max: 1, onnotice: () => {} });
try {
  const applied = await migrate(postgresRunner(client), { appPassword: process.env.APP_DB_PASSWORD });
  console.log(applied.length ? `applied: ${applied.join(', ')}` : 'up to date');
} finally {
  await client.end();
}
