import type { ExecutionContext } from '@nestjs/common';
import { AuthRateLimit } from '../src/auth/rate-limit';
function context(action: string, ip: string, email = 'fixture@example.invalid') {
  return { getHandler: () => ({ name: action }), switchToHttp: () => ({ getRequest: () => ({ ip, body: { email } }) }) } as unknown as ExecutionContext;
}
describe('abuse controls', () => {
  it.each(['login', 'register', 'forgot', 'resend'])('limits %s by account and IP and resets after expiry', action => {
    const limiter = new AuthRateLimit();
    const now = jest.spyOn(Date, 'now').mockReturnValue(0);
    const limit = action === 'login' ? 15 : 5;
    for (let attempt = 0; attempt < limit; attempt++) expect(limiter.canActivate(context(action, '127.0.0.1'))).toBe(true);
    expect(() => limiter.canActivate(context(action, '127.0.0.1'))).toThrow('Too many requests');
    now.mockReturnValue(600001);
    expect(limiter.canActivate(context(action, '127.0.0.1'))).toBe(true);
    now.mockRestore();
  });
  it('limits requests even when attackers change email each time', () => {
    const limiter = new AuthRateLimit();
    for (let attempt = 0; attempt < 10; attempt++) limiter.canActivate(context('register', '127.0.0.1', `a${attempt}@example.invalid`));
    expect(() => limiter.canActivate(context('register', '127.0.0.1', 'fresh@example.invalid'))).toThrow();
  });
});
describe('shared limiter for auth, staff and billing guards', () => {
  const { HttpException } = jest.requireActual('@nestjs/common');
  const original = process.env.RATE_LIMIT_BACKEND;
  afterEach(() => { process.env.RATE_LIMIT_BACKEND = original; });
  function store(limit: number) {
    const counts = new Map<string, number>(); const calls: string[] = [];
    return { calls, check: async (category: string, identity: string, max: number) => { calls.push(category); const k = category + identity; const n = (counts.get(k) ?? 0) + 1; counts.set(k, n); if (n > Math.min(max, limit)) throw new HttpException('Too many requests', 429); } };
  }
  it('auth uses the Postgres store when configured, so two API instances share one count', async () => {
    process.env.RATE_LIMIT_BACKEND = 'postgres';
    const shared = store(1000);
    const a = new AuthRateLimit(undefined, shared as never), b = new AuthRateLimit(undefined, shared as never);
    for (let i = 0; i < 15; i++) await (i % 2 ? a : b).canActivate(context('login', '127.0.0.1'));
    await expect(Promise.resolve(a.canActivate(context('login', '127.0.0.1')))).rejects.toThrow('Too many requests');
    expect(shared.calls).toContain('auth:login:account');
  });
  it('auth keeps the in-memory path when Postgres is not configured', () => {
    delete process.env.RATE_LIMIT_BACKEND;
    const shared = store(0);
    expect(new AuthRateLimit(undefined, shared as never).canActivate(context('login', '127.0.0.1'))).toBe(true);
    expect(shared.calls).toEqual([]);
  });
  it('billing uses the shared store per account', async () => {
    process.env.RATE_LIMIT_BACKEND = 'postgres';
    const { BillingRateLimit } = await import('../src/billing/controller');
    const shared = store(1000), guard = new BillingRateLimit(shared as never);
    const ctx = { switchToHttp: () => ({ getRequest: () => ({ principal: { userId: 'u1' } }) }) } as unknown as ExecutionContext;
    for (let i = 0; i < 10; i++) await guard.canActivate(ctx);
    await expect(Promise.resolve(guard.canActivate(ctx))).rejects.toThrow('Too many requests');
  });
});
