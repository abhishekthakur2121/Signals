import { NextRequest } from 'next/server';
import { describe, expect, it } from 'vitest';
import { NAV } from '../src/components/nav';
import { middleware } from '../src/middleware';

const req = (path: string, headers: Record<string, string> = {}) => new NextRequest(new URL(path, 'http://localhost:3000'), { headers });

describe('middleware', () => {
  it('lets health checks through without a session', () => {
    for (const p of ['/api/healthz', '/api/readyz']) {
      const r = middleware(req(p));
      expect(r.status).toBe(200);
      expect(r.headers.get('x-middleware-next')).toBe('1');
    }
  });

  it('other API routes still need a session', () => {
    expect(middleware(req('/api/events/x')).status).toBe(401);
  });

  it('echoes a sane x-request-id and replaces a bad one', () => {
    expect(middleware(req('/api/healthz', { 'x-request-id': 'lb-abc-12345678' })).headers.get('x-request-id')).toBe('lb-abc-12345678');
    const gen = middleware(req('/api/events/x', { 'x-request-id': 'bad id\twith spaces' })).headers.get('x-request-id');
    expect(gen).toMatch(/^[0-9a-f-]{36}$/);
    expect(middleware(req('/b/x/overview')).headers.get('x-request-id')).toMatch(/^[0-9a-f-]{36}$/);
  });
});

describe('navigation', () => {
  it('Failed sends sits right after the test inbox', () => {
    const keys = NAV.map((n) => n.key);
    expect(keys[keys.indexOf('mail') + 1]).toBe('failed');
    expect(NAV.find((n) => n.key === 'failed')).toMatchObject({ label: 'Failed sends', built: true });
  });
});
