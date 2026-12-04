import 'server-only';
import { z } from 'zod';

const schema = z.object({
  DATABASE_URL: z.string().url(),
  APP_ORIGIN: z.string().url(),
  TRACK_ORIGIN: z.string().url().optional(),
  TRACKING_SECRET: z.string().min(40, 'TRACKING_SECRET must be 32+ random bytes, base64').optional(),
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  PGLITE: z.string().optional(),
});

let cached: z.infer<typeof schema> | null = null;

/** Validated server environment. Throws at first use if misconfigured; never exposes values to the client. */
export function env() {
  if (!cached) {
    const parsed = schema.safeParse(process.env);
    if (!parsed.success) {
      throw new Error(`Invalid environment: ${parsed.error.issues.map((i) => i.path.join('.')).join(', ')}`);
    }
    cached = parsed.data;
  }
  return cached;
}
