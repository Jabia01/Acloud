import { randomBytes } from 'node:crypto';
import type { ExecutionContext } from '@nestjs/common';
import { AuthRateLimit } from '../src/auth/rate-limit';
import { CLIENT_IP_HEADER, clientIp, signClientIp, trustProxySetting, verifiedForwardedIp } from '../src/hardening/client-ip';
const secret = randomBytes(32).toString('hex');
const env = { CLIENT_IP_FORWARD_SECRET: secret } as NodeJS.ProcessEnv;
describe('client IP for rate limits', () => {
  it('uses a correctly signed forwarded address', () => {
    expect(clientIp({ ip: '10.0.0.1', headers: { [CLIENT_IP_HEADER]: signClientIp('203.0.113.7', secret) } }, env)).toBe('203.0.113.7');
  });
  it('ignores unsigned, forged, stale or malformed forwarded addresses', () => {
    const now = Date.now();
    const valid = signClientIp('203.0.113.7', secret, now);
    const forged = valid.replace('203.0.113.7', '198.51.100.9');
    for (const header of [undefined, '203.0.113.7', forged, signClientIp('203.0.113.7', randomBytes(32).toString('hex'), now), signClientIp('203.0.113.7', secret, now - 120000), signClientIp('not-an-ip', secret, now), `${valid};extra`])
      expect(clientIp({ ip: '10.0.0.1', headers: { [CLIENT_IP_HEADER]: header } }, env)).toBe('10.0.0.1');
  });
  it('ignores forwarded addresses entirely when no secret is configured', () => {
    expect(verifiedForwardedIp(signClientIp('203.0.113.7', secret), null)).toBeNull();
    expect(clientIp({ ip: '10.0.0.1', headers: { [CLIENT_IP_HEADER]: signClientIp('203.0.113.7', secret) } }, {} as NodeJS.ProcessEnv)).toBe('10.0.0.1');
  });
  it('refuses weak secrets and unbounded proxy trust', () => {
    expect(() => clientIp({ ip: '10.0.0.1', headers: {} }, { CLIENT_IP_FORWARD_SECRET: 'short' } as NodeJS.ProcessEnv)).toThrow();
    expect(trustProxySetting({} as NodeJS.ProcessEnv)).toBe(false);
    expect(trustProxySetting({ TRUST_PROXY: '1' } as NodeJS.ProcessEnv)).toBe(1);
    for (const value of ['true', '0', '4', 'loopback']) expect(() => trustProxySetting({ TRUST_PROXY: value } as NodeJS.ProcessEnv)).toThrow();
  });
  it('gives two customers behind the same web server separate IP buckets', () => {
    process.env.CLIENT_IP_FORWARD_SECRET = secret;
    try {
      const limiter = new AuthRateLimit();
      const context = (ip: string, n: number) => ({ getHandler: () => ({ name: 'register' }), switchToHttp: () => ({ getRequest: () => ({ ip: '10.0.0.1', headers: { [CLIENT_IP_HEADER]: signClientIp(ip, secret) }, body: { email: `user${n}@example.invalid` } }) }) }) as unknown as ExecutionContext;
      for (let n = 0; n < 10; n++) limiter.canActivate(context('203.0.113.7', n));
      expect(() => limiter.canActivate(context('203.0.113.7', 99))).toThrow('Too many requests');
      expect(limiter.canActivate(context('198.51.100.9', 100))).toBe(true);
    } finally { delete process.env.CLIENT_IP_FORWARD_SECRET; }
  });
});
