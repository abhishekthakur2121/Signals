/**
 * Tiny dependency-free structured logger, shared by the web app, tracking service and worker.
 *
 *   LOG_LEVEL   debug | info (default) | warn | error | silent
 *   LOG_FORMAT  json (default, one object per line) | pretty (for a terminal)
 *
 * Privacy: log lines never carry email bodies, passwords, tokens or full email addresses. Fields
 * with sensitive names are replaced with "[redacted]", email addresses anywhere in a message or a
 * string field are masked (p***@corp.test) and credentials inside URLs are removed.
 * No Node-only APIs at import time, so it is safe to import from edge code too.
 */

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
export type LogFields = Record<string, unknown>;

export interface Logger {
  debug(msg: string, fields?: LogFields): void;
  info(msg: string, fields?: LogFields): void;
  warn(msg: string, fields?: LogFields): void;
  error(msg: string, fields?: LogFields): void;
  /** A logger that adds these fields to every line (for example a request id). */
  child(fields: LogFields): Logger;
  readonly level: LogLevel | 'silent';
}

export interface LoggerOptions {
  /** Component name, e.g. "worker" or "track". */
  name?: string;
  level?: string;
  format?: string;
  fields?: LogFields;
  /** Where lines go (default: stdout for debug/info, stderr for warn/error). */
  write?: (line: string, level: LogLevel) => void;
  now?: () => Date;
}

const RANK: Record<LogLevel | 'silent', number> = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };

/** Keys whose values are never logged. */
const SENSITIVE_KEY = /pass(word)?|secret|token|authori[sz]ation|cookie|session|api[-_]?key|smtp_?url|imap_?url|database_?url|redis_?url|^body$|_body$|^html$|^text$|^content$/i;
const EMAIL = /([A-Za-z0-9._%+-])[A-Za-z0-9._%+-]*@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/g;
const URL_CREDS = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]*(?::[^\s/@]*)?@/gi;

/** "pat.smith@corp.test" -> "p***@corp.test". */
export function maskEmail(email: string): string {
  return email.replace(EMAIL, (_m, first: string, domain: string) => `${first}***@${domain}`);
}

/** Masks email addresses and strips credentials from URLs in free text. */
export function scrub(text: string): string {
  return maskEmail(text.replace(URL_CREDS, '$1***@'));
}

function clean(v: unknown, depth: number): unknown {
  if (v === null || v === undefined) return v;
  if (typeof v === 'string') return scrub(v.length > 2000 ? `${v.slice(0, 2000)}…` : v);
  if (typeof v === 'number' || typeof v === 'boolean') return v;
  if (typeof v === 'bigint') return v.toString();
  if (v instanceof Date) return v.toISOString();
  if (v instanceof Error) {
    const cause = (v as { cause?: unknown }).cause;
    return {
      name: v.name,
      message: scrub(v.message),
      ...(cause instanceof Error ? { cause: scrub(cause.message) } : {}),
    };
  }
  if (depth >= 4) return '[object]';
  if (Array.isArray(v)) return v.slice(0, 50).map((x) => clean(x, depth + 1));
  if (typeof v === 'object') return redact(v as LogFields, depth + 1);
  return String(v);
}

/** Copy of fields that is safe to log. */
export function redact(fields: LogFields, depth = 0): LogFields {
  const out: LogFields = {};
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined) continue;
    out[k] = SENSITIVE_KEY.test(k) && k !== 'requestId' ? '[redacted]' : clean(v, depth);
  }
  return out;
}

const normLevel = (l: string | undefined): LogLevel | 'silent' => {
  const v = (l ?? '').trim().toLowerCase();
  return v in RANK ? (v as LogLevel | 'silent') : 'info';
};

function defaultWrite(line: string, level: LogLevel) {
  const proc = (globalThis as { process?: { stdout?: { write?: (s: string) => unknown }; stderr?: { write?: (s: string) => unknown } } }).process;
  const stream = level === 'warn' || level === 'error' ? proc?.stderr : proc?.stdout;
  if (stream?.write) stream.write(`${line}\n`);
  else if (level === 'error' || level === 'warn') console.error(line);
  else console.log(line);
}

const PRETTY_COLOR: Record<LogLevel, string> = { debug: '\x1b[90m', info: '\x1b[36m', warn: '\x1b[33m', error: '\x1b[31m' };

function prettyValue(v: unknown): string {
  if (typeof v === 'string') return /[\s="]/.test(v) ? JSON.stringify(v) : v;
  return JSON.stringify(v);
}

export function createLogger(opts: LoggerOptions = {}): Logger {
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {};
  const level = normLevel(opts.level ?? env.LOG_LEVEL);
  const pretty = (opts.format ?? env.LOG_FORMAT ?? '').toLowerCase() === 'pretty';
  const write = opts.write ?? defaultWrite;
  const now = opts.now ?? (() => new Date());
  const base = redact({ ...(opts.name ? { name: opts.name } : {}), ...opts.fields });

  const emit = (lvl: LogLevel, msg: string, fields?: LogFields) => {
    if (RANK[lvl] < RANK[level]) return;
    const f = fields ? redact(fields) : {};
    const time = now().toISOString();
    let line: string;
    if (pretty) {
      const { name, ...rest } = { ...base, ...f };
      const extra = Object.entries(rest).map(([k, v]) => `${k}=${prettyValue(v)}`).join(' ');
      line = `${time.slice(11, 23)} ${PRETTY_COLOR[lvl]}${lvl.toUpperCase().padEnd(5)}\x1b[0m ${name ? `[${String(name)}] ` : ''}${scrub(msg)}${extra ? ` \x1b[90m${extra}\x1b[0m` : ''}`;
    } else {
      line = JSON.stringify({ time, level: lvl, ...base, msg: scrub(msg), ...f });
    }
    try { write(line, lvl); } catch { /* logging must never throw */ }
  };

  return {
    level,
    debug: (m, f) => emit('debug', m, f),
    info: (m, f) => emit('info', m, f),
    warn: (m, f) => emit('warn', m, f),
    error: (m, f) => emit('error', m, f),
    child: (fields) => createLogger({ ...opts, level, format: pretty ? 'pretty' : 'json', write, now, fields: { ...opts.fields, ...fields } }),
  };
}

/** Request ids we accept from a caller: short, printable, no spaces. Anything else is replaced. */
export const REQUEST_ID = /^[A-Za-z0-9._:-]{8,128}$/;

/** Uses the caller's x-request-id if it looks sane, otherwise generates one. */
export function requestIdFrom(header: string | string[] | null | undefined): string {
  const v = Array.isArray(header) ? header[0] : header;
  if (v && REQUEST_ID.test(v)) return v;
  return globalThis.crypto.randomUUID();
}
