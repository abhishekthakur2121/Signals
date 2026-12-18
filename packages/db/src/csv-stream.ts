/**
 * Incremental RFC 4180-style CSV parser: feed it text in pieces of any size, get complete records
 * back. Same rules as the original whole-file parser (quoted fields, "" escapes, commas and newlines
 * inside quotes, CRLF / LF / CR line ends, blank lines skipped, leading BOM dropped), but it never
 * holds more than one record in memory, so a 100 MB file costs the same as a 1 KB one.
 */
export class CsvError extends Error {
  override name = 'CsvError';
}

export class CsvStreamParser {
  private field = '';
  private row: string[] = [];
  private rowChars = 0;
  private quoted = false;
  /** Inside quotes we saw a '"' as the last character of a chunk: it is either "" or the closing quote. */
  private quoteSeen = false;
  /** Last record ended on '\r': a '\n' at the start of the next chunk belongs to it. */
  private skipLf = false;
  private started = false;

  /** @param maxRecordChars guard against a stray quote swallowing the rest of the file into one field */
  constructor(private readonly maxRecordChars = 64 * 1024) {}

  push(text: string): string[][] {
    const out: string[][] = [];
    let s = text;
    if (!this.started && s.length) {
      this.started = true;
      if (s.charCodeAt(0) === 0xfeff) s = s.slice(1);
    }
    for (let i = 0; i < s.length; i++) {
      const ch = s[i]!;
      if (this.skipLf) {
        this.skipLf = false;
        if (ch === '\n') continue;
      }
      if (this.quoted) {
        if (this.quoteSeen) {
          this.quoteSeen = false;
          if (ch === '"') { this.add('"'); continue; }
          this.quoted = false; // that quote closed the field; handle ch as unquoted below
        } else if (ch === '"') {
          this.quoteSeen = true;
          continue;
        } else {
          this.add(ch);
          continue;
        }
      }
      if (ch === '"') this.quoted = true;
      else if (ch === ',') { this.row.push(this.field); this.field = ''; }
      else if (ch === '\n' || ch === '\r') {
        if (ch === '\r') this.skipLf = true;
        this.endRow(out);
      } else this.add(ch);
    }
    return out;
  }

  /** Flush the last record (a file need not end with a newline). */
  end(): string[][] {
    const out: string[][] = [];
    this.quoteSeen = false;
    this.quoted = false;
    this.endRow(out);
    return out;
  }

  private add(ch: string) {
    this.field += ch;
    if (++this.rowChars > this.maxRecordChars) throw new CsvError(`A row is longer than ${this.maxRecordChars} characters (is a quote missing?)`);
  }

  private endRow(out: string[][]) {
    this.row.push(this.field);
    this.field = '';
    if (this.row.some((c) => c.trim() !== '')) out.push(this.row);
    this.row = [];
    this.rowChars = 0;
  }
}

/** Decode byte chunks (or pass through strings) and yield CSV records as they complete. */
export async function* csvRecords(input: AsyncIterable<Uint8Array | string>, maxRecordChars?: number): AsyncGenerator<string[]> {
  const parser = new CsvStreamParser(maxRecordChars);
  const decoder = new TextDecoder('utf-8');
  for await (const chunk of input) {
    const text = typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
    yield* parser.push(text);
  }
  yield* parser.push(decoder.decode());
  yield* parser.end();
}
