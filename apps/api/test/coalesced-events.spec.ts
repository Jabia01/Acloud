import { EventCoalescer } from '../src/hardening/coalesced-events';
function fakeDb() {
  const calls: { sql: string; params: unknown[] }[] = [];
  return { calls, query: async (sql: string, params: unknown[] = []) => { calls.push({ sql, params }); return {}; } };
}
describe('coalesced unauthenticated events', () => {
  it('writes one metric row per code per flush with the exact count', async () => {
    const db = fakeDb(), c = new EventCoalescer(db, 60_000);
    for (let n = 0; n < 500; n++) c.count('RATE_LIMITED');
    c.count('LOGIN_OK', 3);
    await c.flush();
    const rows = db.calls.filter(x => x.sql.includes('metric_events'));
    expect(rows.map(r => [r.params[1], r.params[2]])).toEqual([['RATE_LIMITED', 500], ['LOGIN_OK', 3]]);
    await c.flush();
    expect(db.calls.filter(x => x.sql.includes('metric_events'))).toHaveLength(2);
  });
  it('keeps at most one immutable security marker per code per interval', async () => {
    const db = fakeDb(), c = new EventCoalescer(db, 60_000, 60_000);
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
    for (let n = 0; n < 1000; n++) c.security('CUSTOMER_LOGIN_FAILED');
    now.mockReturnValue(1_060_000);
    c.security('CUSTOMER_LOGIN_FAILED');
    now.mockRestore();
    await c.flush();
    expect(db.calls.filter(x => x.sql.includes('operational_security_events'))).toHaveLength(2);
    expect(db.calls.find(x => x.sql.includes('metric_events'))?.params[2]).toBe(1001);
  });
  it('never throws when the database is unavailable', async () => {
    const c = new EventCoalescer({ query: async () => { throw new Error('down'); } }, 60_000);
    c.security('CUSTOMER_RATE_LIMIT');
    await expect(c.flush()).resolves.toBeUndefined();
  });
});
