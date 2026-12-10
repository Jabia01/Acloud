import type { ExecutionContext } from '@nestjs/common';
import { EventEmitter } from 'node:events';
import { AuthRateLimit } from '../src/auth/rate-limit';
function context(action: string, ip: string, email = 'fixture@example.invalid', response = Object.assign(new EventEmitter(), { statusCode: 200 })) {
  return { getHandler: () => ({ name: action }), switchToHttp: () => ({ getRequest: () => ({ ip, body: { email } }), getResponse: () => response }) } as unknown as ExecutionContext;
}
function attempt(limiter: AuthRateLimit, action: string, ip: string, status: number, email?: string) {
  const response = Object.assign(new EventEmitter(), { statusCode: status });
  const allowed = limiter.canActivate(context(action, ip, email, response));
  response.emit('finish');
  return allowed;
}
describe('abuse controls', () => {
  it.each(['register', 'forgot', 'resend'])('limits %s by account and IP and resets after expiry', action => {
    const limiter = new AuthRateLimit();
    const now = jest.spyOn(Date, 'now').mockReturnValue(0);
    const limit = 5;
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
  it('locks an account after 15 failed logins and lets it recover after expiry', () => {
    const limiter = new AuthRateLimit();
    const now = jest.spyOn(Date, 'now').mockReturnValue(0);
    for (let n = 0; n < 15; n++) expect(attempt(limiter, 'login', `10.0.0.${n}`, 401)).toBe(true);
    expect(() => attempt(limiter, 'login', '10.0.1.1', 200)).toThrow('Too many requests');
    now.mockReturnValue(600001);
    expect(attempt(limiter, 'login', '10.0.1.1', 200)).toBe(true);
    now.mockRestore();
  });
  it('never locks an account out for successful logins', () => {
    const limiter = new AuthRateLimit();
    for (let n = 0; n < 25; n++) expect(attempt(limiter, 'login', `10.0.0.${n}`, 200)).toBe(true);
  });
  it('still limits logins per IP whatever the outcome', () => {
    const limiter = new AuthRateLimit();
    for (let n = 0; n < 30; n++) attempt(limiter, 'login', '127.0.0.1', 200, `u${n}@example.invalid`);
    expect(() => attempt(limiter, 'login', '127.0.0.1', 200, 'fresh@example.invalid')).toThrow();
  });
});
