import 'server-only';
import { createLogger } from '@signal/db';

/** Structured server-side logger for the web app (LOG_LEVEL, LOG_FORMAT; see packages/db/src/log.ts). */
export const log = createLogger({ name: 'web' });
