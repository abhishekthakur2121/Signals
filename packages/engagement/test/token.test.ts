import { randomBytes, randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { signToken, verifyToken } from '../src/token';

const secret = randomBytes(32).toString('base64');
const claims = { o: randomUUID(), m: randomUUID(), l: randomUUID(), k: 'c' as const };

describe('tracking tokens', () => {
  it('round-trips', () => {
    expect(verifyToken(signToken(claims, secret), secret)).toEqual(claims);
  });

  it('rejects a token signed with another secret', () => {
    expect(verifyToken(signToken(claims, secret), randomBytes(32).toString('base64'))).toBeNull();
  });

  it('rejects tampered payloads', () => {
    const [, sig] = signToken(claims, secret).split('.');
    const forged = Buffer.from(JSON.stringify({ ...claims, o: randomUUID() })).toString('base64url');
    expect(verifyToken(`${forged}.${sig}`, secret)).toBeNull();
  });

  it('rejects malformed input', () => {
    for (const t of ['', '.', 'abc', 'a.b.c', 'x'.repeat(600)]) expect(verifyToken(t, secret)).toBeNull();
  });

  it('requires a link id for clicks', () => {
    const t = signToken({ o: claims.o, m: claims.m, k: 'c' }, secret);
    expect(verifyToken(t, secret)).toBeNull();
  });

  it('refuses short secrets', () => {
    expect(() => signToken(claims, 'c2hvcnQ=')).toThrow();
  });
});
