import { describe, expect, it } from 'vitest';
import { can, defaultBiz, resolveScope } from '../src/lib/auth/permissions';
import { csvCell, toCsv } from '../src/lib/csv';

const A = '11111111-1111-4111-8111-111111111111';
const G = '22222222-2222-4222-8222-222222222222';
const T = '33333333-3333-4333-8333-333333333333';
const directory = [
  { id: A, slug: 'aivaco', name: 'AiVACO', color: '#000000' },
  { id: G, slug: 'gempro', name: 'Gempro', color: '#000000' },
  { id: T, slug: 'triark', name: 'Triark', color: '#000000' },
];
const admin = { groupRole: 'group_admin' as const, roles: {}, orgIds: [A, G, T], directory };
const analyst = { groupRole: null, roles: { [A]: 'analyst' as const, [G]: 'viewer' as const }, orgIds: [A, G], directory };

describe('permissions', () => {
  it('group admins can do everything in their group', () => {
    expect(can(admin, T, 'view_recipients')).toBe(true);
    expect(can(admin, T, 'manage')).toBe(true);
  });
  it('business roles are per business', () => {
    expect(can(analyst, A, 'view_recipients')).toBe(true);
    expect(can(analyst, G, 'view_recipients')).toBe(false);
    expect(can(analyst, G, 'view_aggregates')).toBe(true);
    expect(can(analyst, A, 'manage')).toBe(false);
  });
  it('nothing is allowed outside accessible businesses, whatever the roles map says', () => {
    expect(can({ ...analyst, roles: { ...analyst.roles, [T]: 'owner' } }, T, 'view_aggregates')).toBe(false);
  });
});

describe('scope resolution', () => {
  it('group view only for group roles', () => {
    expect(resolveScope(admin, 'all').kind).toBe('group');
    expect(resolveScope(analyst, 'all').kind).toBe('not_found');
  });
  it('known but inaccessible business is denied, unknown is not found', () => {
    expect(resolveScope(analyst, 'triark').kind).toBe('denied');
    expect(resolveScope(analyst, 'nope').kind).toBe('not_found');
    expect(resolveScope(analyst, 'aivaco')).toMatchObject({ kind: 'org', orgIds: [A] });
  });
  it('lands business users on their first business', () => {
    expect(defaultBiz(admin)).toBe('all');
    expect(defaultBiz(analyst)).toBe('aivaco');
    expect(defaultBiz({ ...analyst, orgIds: [] })).toBeNull();
  });
});

describe('csv', () => {
  it('neutralises spreadsheet formulas', () => {
    expect(csvCell('=HYPERLINK("x")')).toBe(`"'=HYPERLINK(""x"")"`);
    expect(csvCell('+1')).toBe("'+1");
    expect(csvCell('@SUM(A1)')).toBe("'@SUM(A1)");
  });
  it('quotes commas and newlines', () => {
    expect(toCsv(['a'], [['x,y'], ['l1\nl2']])).toBe('a\r\n"x,y"\r\n"l1\nl2"\r\n');
  });
});
