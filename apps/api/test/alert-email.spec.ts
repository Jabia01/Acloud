import { randomBytes, randomUUID } from 'node:crypto';
import { ResendAlertSink, alertEmailText, alertSinkFromEnvironment } from '../src/hardening/alert-email';
import { PendingAlertSink, type Alert } from '../src/hardening/observability';
const env = () => ({ APP_ENV: 'staging', EMAIL_PROVIDER: 'resend', RESEND_API_KEY: 're_' + randomBytes(16).toString('hex'), SMTP_FROM: 'alerts@generated.test' } as NodeJS.ProcessEnv);
const alert = (summary: Record<string, unknown> = { count: 3 }): Alert => ({ id: randomUUID(), code: 'PROTECTED_INTEGRITY_ISSUE', severity: 'CRITICAL', summary: summary as Alert['summary'] });
describe('ops alert email', () => {
  it('stays undelivered until an address is configured', () => {
    expect(alertSinkFromEnvironment({} as NodeJS.ProcessEnv)).toBeInstanceOf(PendingAlertSink);
    expect(alertSinkFromEnvironment({ ...env(), ALERT_EMAIL_TO: 'ops@generated.test' })).toBeInstanceOf(ResendAlertSink);
  });
  it('refuses a non-Resend provider or an invalid address', () => {
    expect(() => alertSinkFromEnvironment({ ...env(), EMAIL_PROVIDER: 'smtp', ALERT_EMAIL_TO: 'ops@generated.test' })).toThrow();
    expect(() => alertSinkFromEnvironment({ ...env(), ALERT_EMAIL_TO: 'not an address' })).toThrow();
  });
  it('sends only the code, severity, environment and reviewed counts', async () => {
    let sent: any;
    const transport = (async (_url: unknown, init?: RequestInit) => { sent = JSON.parse(String(init?.body)); return new Response(JSON.stringify({ id: 'generated' })); }) as typeof fetch;
    const event = alert({ count: 3, objectKey: 'objects/secret', email: 'customer@example.invalid' });
    await new ResendAlertSink('ops@generated.test', env(), transport).send(event);
    expect(sent.to).toEqual(['ops@generated.test']);
    expect(sent.subject).toBe('[Acloud staging] CRITICAL: PROTECTED_INTEGRITY_ISSUE');
    expect(sent.text).toContain('count: 3');
    expect(sent.text).not.toMatch(/objects\/secret|customer@example/);
  });
  it('reports failed delivery so the alert stays pending for retry', async () => {
    const failing = (async () => new Response('{}', { status: 500 })) as unknown as typeof fetch;
    await expect(new ResendAlertSink('ops@generated.test', env(), failing).send(alert())).rejects.toThrow('Alert delivery unavailable');
    await expect(new ResendAlertSink('ops@generated.test', { ...env(), RESEND_API_KEY: '' }, failing).send(alert())).rejects.toThrow();
  });
  it('formats a readable body', () => {
    expect(alertEmailText(alert(), 'staging', new Date(0))).toContain('Time (UTC): 1970-01-01T00:00:00.000Z');
  });
});
