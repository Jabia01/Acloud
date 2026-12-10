import 'reflect-metadata';
import { before, after, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { AccountMailer, MemoryAccountMailer } from '../src/auth/mail';
import {AuthModule} from '../src/auth/auth.module';
import { AuthRateLimit } from '../src/auth/rate-limit';
import { SafeErrors } from '../src/auth/safe-errors';
import { digest } from '../src/auth/auth.service';
import { PasswordService } from '../src/auth/password.service';

describe('real PostgreSQL account security', { concurrency: false }, () => {
  let app: INestApplication;
  let pool: Pool;
  let admin: Pool;
  const originalURL = process.env.DATABASE_URL;
  const schema = `auth_test_${randomUUID().replaceAll('-', '')}`;
  const mail = new MemoryAccountMailer();
  // Fresh limiter per request for flow coverage. The actual guard is tested below
  // in a separate app and in unit tests; no application setting disables it.
  const flowLimiter = { canActivate: () => true };
  let address: string;
  let password: string;
  let userId: string;
  before(async () => {
    const url = new URL(originalURL!);
    assert.ok(['127.0.0.1', 'localhost'].includes(url.hostname), 'Integration requires a local database');
    admin = new Pool({ connectionString: originalURL });
    await admin.query(`CREATE SCHEMA ${schema}`);
    url.searchParams.set('options', `-c search_path=${schema}`);
    process.env.DATABASE_URL = url.href;
    const { migrate } = await import('../../../scripts/migrate.mjs');
    assert.equal(await migrate(), 18);
    assert.equal(await migrate(), 0);
    pool = new Pool({ connectionString: url.href });
    const module = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(AccountMailer).useValue(mail).overrideGuard(AuthRateLimit).useValue(flowLimiter).compile();
    app = module.createNestApplication(); app.useGlobalFilters(new SafeErrors()); await app.init();
  });
  after(async () => {
    await app?.close(); await pool?.end();
    // Drop only this generated test fixture schema, never application/customer tables.
    if (admin) { await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); await admin.end(); }
    if (originalURL === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = originalURL;
  });
  const post = (path: string, body: unknown) => request(app.getHttpServer()).post(path).send(body);
  const get = (path: string, token: string) => request(app.getHttpServer()).get(path).set('Authorization', `Bearer ${token}`);
  const remove = (path: string, token: string) => request(app.getHttpServer()).delete(path).set('Authorization', `Bearer ${token}`);
  const login = (deviceIdentifier?: string) => post('/auth/login', { email: address, password, ...(deviceIdentifier ? { device: { identifier: deviceIdentifier, displayName: 'Fixture phone', platform: 'ios' } } : {}) });
  beforeEach(async () => {
    address = `fixture-${randomUUID()}@example.invalid`; password = randomUUID().repeat(2);
    await post('/auth/register', { email: address, password }).expect(202);
    userId = (await pool.query('SELECT id FROM users WHERE email_normalized=$1', [address])).rows[0].id;
  });
  const message = (kind: 'verify' | 'reset') => mail.messages.filter(m => m.to === address && m.kind === kind).at(-1)!;
  const safe = (value: unknown, raw?: string) => {
    const data = JSON.stringify(value);
    assert.ok(!/password_hash|passwordHash|token_hash|tokenHash|\$argon2|DATABASE_URL/.test(data));
    assert.ok(!data.includes(password));
    if (raw) assert.ok(!data.includes(raw));
  };
  test('registration, normalization, duplicate suppression and password hashing', async () => {
    const response = await post('/auth/register', { email: `  ${address.toUpperCase()}  `, password }).expect(202);
    assert.deepEqual(response.body, { message: 'If eligible, an email has been sent.' });
    const users = await pool.query('SELECT password_hash FROM users WHERE email_normalized=$1', [address]);
    assert.equal(users.rowCount, 1); assert.match(users.rows[0].password_hash, /^\$argon2id\$/);
    assert.notEqual(users.rows[0].password_hash, password); safe(response.body, message('verify').token);
    assert.equal(mail.messages.filter(m => m.to === address && m.kind === 'verify').length, 1);
  });
  test('authentication is not blocked by a long-held lock on the user row', async () => {
    const token = (await login().expect(200)).body.sessionToken as string;
    const holder = await pool.connect();
    try {
      await holder.query('BEGIN'); await holder.query('SELECT id FROM users WHERE id=$1 FOR UPDATE', [userId]);
      // The statement timeout is 2 seconds; a locking guard would fail with 503 here.
      await get('/me', token).expect(200);
      await pool.query("UPDATE sessions SET revoked_at=now() WHERE token_hash=$1", [digest(token)]);
      await get('/me', token).expect(401);
    } finally { await holder.query('ROLLBACK').catch(() => {}); holder.release(); }
  });
  test('password policy rejects short input without truncating long passwords', async () => {
    await post('/auth/register', { email: `short-${randomUUID()}@example.invalid`, password: 'x'.repeat(11) }).expect(400);
    const longAddress = `long-${randomUUID()}@example.invalid`; const long = '🔒'.repeat(100);
    await post('/auth/register', { email: longAddress, password: long }).expect(202);
    await post('/auth/login', { email: longAddress, password: long }).expect(200);
    await post('/auth/login', { email: longAddress, password: long.slice(0, -2) }).expect(401);
  });
  test('concurrent registration creates exactly one account and verification mail', async () => {
    const fresh = `parallel-${randomUUID()}@example.invalid`;
    const responses = await Promise.all([post('/auth/register', { email: fresh, password }), post('/auth/register', { email: fresh.toUpperCase(), password })]);
    assert.deepEqual(responses.map(r => r.status), [202, 202]);
    assert.equal((await pool.query('SELECT id FROM users WHERE email_normalized=$1', [fresh])).rowCount, 1);
    assert.equal(mail.messages.filter(m => m.to.toLowerCase() === fresh).length, 1);
  });
  test('correct login succeeds; wrong/unknown/disabled credentials have identical responses', async () => {
    await login().expect(200);
    const wrong = await post('/auth/login', { email: address, password: randomUUID() }).expect(401);
    const absent = await post('/auth/login', { email: `absent-${randomUUID()}@example.invalid`, password }).expect(401);
    await pool.query("UPDATE users SET status='DISABLED' WHERE id=$1", [userId]);
    const disabled = await login().expect(401);
    assert.deepEqual(wrong.body, { message: 'Invalid credentials' }); assert.deepEqual(absent.body, wrong.body); assert.deepEqual(disabled.body, wrong.body);
  });
  test('session limit has a clear message only after valid credentials, without revoking sessions', async () => {
    const limit = 10;
    const saved = process.env.MAX_ACTIVE_SESSIONS; process.env.MAX_ACTIVE_SESSIONS = String(limit);
    try {
      for (let i = 0; i < limit; i++) await pool.query("INSERT INTO sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 day')", [randomUUID(),userId,digest(randomUUID())]);
      const capped = await login().expect(409);
      assert.deepEqual(capped.body,{message:'Session limit reached. Sign out of another browser or device, then try again.'});
      assert.equal(capped.headers['cache-control'],'no-store'); safe(capped.body);
      await post('/auth/login',{email:address,password:randomUUID()}).expect(401,{message:'Invalid credentials'});
      assert.equal((await pool.query('SELECT count(*)::int n FROM sessions WHERE user_id=$1 AND revoked_at IS NULL AND expires_at>now()',[userId])).rows[0].n,limit);
      await pool.query("UPDATE sessions SET revoked_at=now() WHERE id=(SELECT id FROM sessions WHERE user_id=$1 LIMIT 1)",[userId]);
      await login().expect(200);
    } finally { if(saved===undefined)delete process.env.MAX_ACTIVE_SESSIONS;else process.env.MAX_ACTIVE_SESSIONS=saved; }
  });
  test('expired and revoked sessions do not block sign-in', async () => {
    const saved=process.env.MAX_ACTIVE_SESSIONS;process.env.MAX_ACTIVE_SESSIONS='1';
    try {
      await pool.query("INSERT INTO sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()-interval '1 day')",[randomUUID(),userId,digest(randomUUID())]);
      await pool.query("INSERT INTO sessions(id,user_id,token_hash,expires_at,revoked_at) VALUES($1,$2,$3,now()+interval '1 day',now())",[randomUUID(),userId,digest(randomUUID())]);
      await login().expect(200);
      await login().expect(409);
    } finally { if(saved===undefined)delete process.env.MAX_ACTIVE_SESSIONS;else process.env.MAX_ACTIVE_SESSIONS=saved; }
  });
  test('concurrent sign-ins cannot exceed the session limit', async () => {
    const saved=process.env.MAX_ACTIVE_SESSIONS;process.env.MAX_ACTIVE_SESSIONS='1';
    try {
      const results=await Promise.all([login(),login()]);
      assert.deepEqual(results.map(r=>r.status).sort(),[200,409]);
      assert.equal((await pool.query('SELECT count(*)::int n FROM sessions WHERE user_id=$1 AND revoked_at IS NULL AND expires_at>now()',[userId])).rows[0].n,1);
    } finally { if(saved===undefined)delete process.env.MAX_ACTIVE_SESSIONS;else process.env.MAX_ACTIVE_SESSIONS=saved; }
  });
  test('repeat web login rotates only the same browser even at the session cap', async () => {
    const browser=randomUUID(),other=randomUUID(),native=randomUUID();
    const web=(identifier=browser,pass=password)=>post('/auth/login',{email:address,password:pass,device:{identifier,displayName:'Browser fixture',platform:'web'}});
    const first=await web().expect(200),secondBrowser=await web(other).expect(200),ipad=await login(native).expect(200);
    // Simulate older duplicate browser sessions without exposing bearer tokens.
    await pool.query("INSERT INTO sessions(id,user_id,token_hash,device_id,expires_at) SELECT $1,user_id,$2,device_id,expires_at FROM sessions WHERE id=$3",[randomUUID(),digest(randomUUID()),first.body.sessionId]);
    const saved=process.env.MAX_ACTIVE_SESSIONS;process.env.MAX_ACTIVE_SESSIONS='4';
    try {
      await web(browser,randomUUID()).expect(401);
      await get('/me',first.body.sessionToken).expect(200);
      const replacement=await web().expect(200);
      await get('/me',first.body.sessionToken).expect(401);
      await get('/me',replacement.body.sessionToken).expect(200);
      await get('/me',secondBrowser.body.sessionToken).expect(200);
      await get('/me',ipad.body.sessionToken).expect(200);
      assert.equal((await pool.query('SELECT count(*)::int n FROM sessions WHERE user_id=$1 AND revoked_at IS NULL AND expires_at>now()',[userId])).rows[0].n,3);
      assert.equal((await pool.query("SELECT count(*)::int n FROM auth_audit_events WHERE user_id=$1 AND event='SESSION_REVOKED'",[userId])).rows[0].n,2);
      const concurrent=await Promise.all([web(),web()]);assert.deepEqual(concurrent.map(r=>r.status),[200,200]);
      assert.equal((await pool.query('SELECT count(*)::int n FROM sessions WHERE user_id=$1 AND revoked_at IS NULL AND expires_at>now()',[userId])).rows[0].n,3);
    } finally {if(saved===undefined)delete process.env.MAX_ACTIVE_SESSIONS;else process.env.MAX_ACTIVE_SESSIONS=saved;}
  });
  test('claiming web platform cannot rotate an existing iPad session',async()=>{
    const identifier=randomUUID(),ipad=await login(identifier).expect(200);
    const saved=process.env.MAX_ACTIVE_SESSIONS;process.env.MAX_ACTIVE_SESSIONS='1';
    try {
      await post('/auth/login',{email:address,password,device:{identifier,displayName:'Claimed browser',platform:'web'}}).expect(401);
      await get('/me',ipad.body.sessionToken).expect(200);
    }finally{if(saved===undefined)delete process.env.MAX_ACTIVE_SESSIONS;else process.env.MAX_ACTIVE_SESSIONS=saved;}
  });
  test('explicit password-verified recovery signs out only the requested account and frees its slot',async()=>{
    const otherAddress=`other-${randomUUID()}@example.invalid`;await post('/auth/register',{email:otherAddress,password}).expect(202);
    const foreign=await post('/auth/login',{email:otherAddress,password}).expect(200),old=await login(randomUUID()).expect(200);
    const saved=process.env.MAX_ACTIVE_SESSIONS;process.env.MAX_ACTIVE_SESSIONS='1';
    try{
      await login().expect(409);await get('/me',old.body.sessionToken).expect(200);
      await post('/auth/login',{email:address,password:randomUUID(),signOutOtherSessions:true}).expect(401);await get('/me',old.body.sessionToken).expect(200);
      await post('/auth/login',{email:address,password,signOutOtherSessions:'true'}).expect(401);await get('/me',old.body.sessionToken).expect(200);
      const replacement=await post('/auth/login',{email:address,password,signOutOtherSessions:true,device:{identifier:randomUUID(),platform:'web',displayName:'Recovered browser'}}).expect(200);
      await get('/me',old.body.sessionToken).expect(401);await get('/me',replacement.body.sessionToken).expect(200);await get('/me',foreign.body.sessionToken).expect(200);
      assert.equal((await pool.query("SELECT count(*)::int n FROM sessions WHERE user_id=$1 AND revoked_at IS NULL AND expires_at>now()",[userId])).rows[0].n,1);
      assert.ok((await pool.query("SELECT 1 FROM auth_audit_events WHERE user_id=$1 AND event='SESSION_REVOKED' AND target_id=$2",[userId,old.body.sessionId])).rowCount);
      await post('/auth/logout',{}).set('Authorization','Bearer '+replacement.body.sessionToken).expect(200);await login().expect(200);
    }finally{if(saved===undefined)delete process.env.MAX_ACTIVE_SESSIONS;else process.env.MAX_ACTIVE_SESSIONS=saved;}
  });
  test('failed device registration rolls back explicit recovery revocations',async()=>{
    const identifier=randomUUID(),old=await login(identifier).expect(200);
    await post('/auth/login',{email:address,password,signOutOtherSessions:true,device:{identifier,platform:'web',displayName:'Invalid platform change'}}).expect(401);
    await get('/me',old.body.sessionToken).expect(200);
  });
  test('session issuance stores only its hash; /me is authenticated and returns safe fields', async () => {
    await request(app.getHttpServer()).get('/me').expect(401);
    const response = await login().expect(200); const raw = response.body.sessionToken;
    assert.match(raw, /^[A-Za-z0-9_-]{43}$/);
    const row = (await pool.query('SELECT * FROM sessions WHERE id=$1', [response.body.sessionId])).rows[0];
    assert.equal(row.token_hash, digest(raw)); assert.ok(!JSON.stringify(row).includes(raw));
    const me = await get('/me', raw).expect(200);
    assert.deepEqual(Object.keys(me.body).sort(), ['email', 'emailVerified', 'id', 'status']); assert.equal(me.body.emailVerified, false); safe(me.body, raw);
    const sessionList = await get('/sessions', raw).expect(200); safe(sessionList.body, raw); assert.equal(sessionList.body[0].current, true);
    assert.equal(response.headers['cache-control'], 'no-store');
  });
  test('session expiration and disabled account invalidate existing credentials', async () => {
    const first = await login().expect(200);
    await pool.query("UPDATE sessions SET expires_at=now()-interval '1 second' WHERE id=$1", [first.body.sessionId]);
    await get('/me', first.body.sessionToken).expect(401);
    const second = await login().expect(200);
    await pool.query("UPDATE users SET status='DISABLED' WHERE id=$1", [userId]);
    await get('/me', second.body.sessionToken).expect(401);
  });
  test('logout revokes the session and rejects replay', async () => {
    const response = await login().expect(200); const raw = response.body.sessionToken;
    const logout = await post('/auth/logout', {}).set('Authorization', `Bearer ${raw}`).expect(200); safe(logout.body, raw);
    await get('/me', raw).expect(401);
  });
  test('individual and all-other session revocation preserve the current session', async () => {
    const current = await login().expect(200); const second = await login().expect(200); const third = await login().expect(200);
    await remove(`/sessions/${second.body.sessionId}`, current.body.sessionToken).expect(200);
    await get('/me', second.body.sessionToken).expect(401);
    await remove('/sessions', current.body.sessionToken).expect(200);
    await get('/me', third.body.sessionToken).expect(401); await get('/me', current.body.sessionToken).expect(200);
    const audits = await pool.query("SELECT event FROM auth_audit_events WHERE user_id=$1 AND event IN ('SESSION_REVOKED','OTHER_SESSIONS_REVOKED')", [userId]); assert.equal(audits.rowCount, 2);
  });
  test('verification token is hashed, succeeds once, and updates /me', async () => {
    const raw = message('verify').token;
    const row = (await pool.query('SELECT token_hash FROM email_verification_tokens WHERE user_id=$1', [userId])).rows[0]; assert.equal(row.token_hash, digest(raw));
    const response = await post('/auth/email/verify', { token: raw }).expect(200); safe(response.body, raw);
    await post('/auth/email/verify', { token: raw }).expect(400);
    const session = await login().expect(200); assert.equal((await get('/me', session.body.sessionToken)).body.emailVerified, true);
  });
  test('expired verification fails; resend invalidates the old token', async () => {
    const old = message('verify').token;
    await pool.query("UPDATE email_verification_tokens SET expires_at=now()-interval '1 second' WHERE user_id=$1", [userId]);
    await post('/auth/email/verify', { token: old }).expect(400);
    await post('/auth/email/resend', { email: address }).expect(202);
    const fresh = message('verify').token; assert.notEqual(fresh, old);
    await post('/auth/email/verify', { token: fresh }).expect(200);
  });
  test('concurrent verification consumption has exactly one winner', async () => {
    const raw = message('verify').token;
    const responses = await Promise.all([post('/auth/email/verify', { token: raw }), post('/auth/email/verify', { token: raw })]);
    assert.deepEqual(responses.map(r => r.status).sort(), [200, 400]);
  });
  test('forgot-password does not enumerate; reset token stored only as a hash', async () => {
    const known = await post('/auth/password/forgot', { email: address }).expect(202);
    const absent = await post('/auth/password/forgot', { email: `unknown-${randomUUID()}@example.invalid` }).expect(202);
    assert.deepEqual(known.body, absent.body); safe(known.body, message('reset').token);
    const row = (await pool.query('SELECT token_hash FROM password_reset_tokens WHERE user_id=$1', [userId])).rows[0]; assert.equal(row.token_hash, digest(message('reset').token));
  });
  test('repeated forgot-password requests cannot kill a recent reset link; using one kills all', async () => {
    await post('/auth/password/forgot', { email: address }).expect(202); const first = message('reset').token;
    await post('/auth/password/forgot', { email: address }).expect(202); await post('/auth/password/forgot', { email: address }).expect(202);
    const latest = message('reset').token;
    assert.equal(Number((await pool.query('SELECT count(*) n FROM password_reset_tokens WHERE user_id=$1 AND used_at IS NULL', [userId])).rows[0].n), 3);
    await post('/auth/password/forgot', { email: address }).expect(202);
    assert.equal(Number((await pool.query('SELECT count(*) n FROM password_reset_tokens WHERE user_id=$1 AND used_at IS NULL', [userId])).rows[0].n), 3);
    await post('/auth/password/reset', { token: first, password: randomUUID() }).expect(400);
    const replacement = randomUUID().repeat(2);
    await post('/auth/password/reset', { token: latest, password: replacement }).expect(200);
    assert.equal(Number((await pool.query('SELECT count(*) n FROM password_reset_tokens WHERE user_id=$1 AND used_at IS NULL', [userId])).rows[0].n), 0);
    password = replacement; await login().expect(200);
  });
  test('expired reset fails and does not change password', async () => {
    await post('/auth/password/forgot', { email: address }).expect(202); const raw = message('reset').token;
    await pool.query("UPDATE password_reset_tokens SET expires_at=now()-interval '1 second' WHERE user_id=$1", [userId]);
    await post('/auth/password/reset', { token: raw, password: randomUUID() }).expect(400); await login().expect(200);
  });
  test('reset succeeds once, revokes all sessions and invalidates all outstanding reset links', async () => {
    const first = await login().expect(200); const second = await login().expect(200);
    await post('/auth/password/forgot', { email: address }).expect(202); const raw = message('reset').token; const replacement = randomUUID().repeat(2);
    const reset = await post('/auth/password/reset', { token: raw, password: replacement }).expect(200); safe(reset.body, raw);
    await post('/auth/password/reset', { token: raw, password: randomUUID() }).expect(400);
    await get('/me', first.body.sessionToken).expect(401); await get('/me', second.body.sessionToken).expect(401);
    await login().expect(401); password = replacement; await login().expect(200);
  });
  test('password reset preserves pending upload IDs, accepted parts and cloud reservations for the same account',async()=>{
    const identifier=randomUUID(),first=await login(identifier).expect(200),device=(await pool.query('SELECT id FROM devices WHERE user_id=$1 AND device_identifier=$2',[userId,identifier])).rows[0].id;
    const asset=randomUUID(),upload=randomUUID(),key=randomUUID(),checksum='a'.repeat(64);
    await pool.query("INSERT INTO assets(id,user_id,device_id,media_type,expected_size_bytes,expected_checksum,storage_object_key,status) VALUES($1,$2,$3,'test',100,$4,$5,'UPLOADING')",[asset,userId,device,checksum,'generated/'+asset]);
    await pool.query("INSERT INTO upload_sessions(id,user_id,asset_id,idempotency_key,request_hash,status,expected_size_bytes,expected_checksum,expires_at,transfer_mode,part_size_bytes,multipart_upload_id) VALUES($1,$2,$3,$4,$5,'UPLOADING',100,$5,now()+interval '1 day','multipart',5242880,'generated-multipart')",[upload,userId,asset,key,checksum]);
    await pool.query("INSERT INTO upload_parts(upload_session_id,part_number,expected_size_bytes,expected_checksum,storage_etag,completed_at) VALUES($1,1,100,$2,'generated-etag',now())",[upload,checksum]);
    await pool.query('INSERT INTO development_entitlements(user_id,quota_bytes,reserved_bytes) VALUES($1,5000000000,100) ON CONFLICT(user_id) DO UPDATE SET reserved_bytes=100',[userId]);
    const snapshot=async()=>({session:(await pool.query('SELECT id,asset_id,idempotency_key,status,multipart_upload_id FROM upload_sessions WHERE id=$1',[upload])).rows[0],part:(await pool.query('SELECT part_number,storage_etag,completed_at FROM upload_parts WHERE upload_session_id=$1',[upload])).rows[0],reserved:(await pool.query('SELECT reserved_bytes FROM development_entitlements WHERE user_id=$1',[userId])).rows[0].reserved_bytes});
    const before=await snapshot();await post('/auth/password/forgot',{email:address}).expect(202);const raw=message('reset').token,replacement=randomUUID().repeat(2);await post('/auth/password/reset',{token:raw,password:replacement}).expect(200);
    await get('/me',first.body.sessionToken).expect(401);password=replacement;const renewed=await login(identifier).expect(200);await get('/me',renewed.body.sessionToken).expect(200);assert.deepEqual(await snapshot(),before);assert.equal((await pool.query('SELECT revoked_at FROM devices WHERE id=$1',[device])).rows[0].revoked_at,null);
  });
  test('concurrent password reset cannot replay or double-consume a token', async () => {
    await post('/auth/password/forgot', { email: address }).expect(202); const raw = message('reset').token;
    const responses = await Promise.all([post('/auth/password/reset', { token: raw, password: randomUUID() }), post('/auth/password/reset', { token: raw, password: randomUUID() })]);
    assert.deepEqual(responses.map(r => r.status).sort(), [200, 400]);
  });
  test('a login verified before a concurrent reset cannot issue an old-password session', async () => {
    await post('/auth/password/forgot', { email: address }).expect(202);
    const raw = message('reset').token;
    const passwords = app.select(AuthModule).get(PasswordService, {strict:true});
    const originalVerify = passwords.verify.bind(passwords);
    let notify!: () => void; let release!: () => void;
    const verified = new Promise<void>(resolve => { notify = resolve; });
    const resume = new Promise<void>(resolve => { release = resolve; });
    passwords.verify = async (hash, value) => { const result = await originalVerify(hash, value); notify(); await resume; return result; };
    const pending = login().then(response => response);
    try {
      await verified;
      await post('/auth/password/reset', { token: raw, password: randomUUID() }).expect(200);
      release(); assert.equal((await pending).status, 401);
      assert.equal((await pool.query('SELECT id FROM sessions WHERE user_id=$1 AND revoked_at IS NULL', [userId])).rowCount, 0);
    } finally { release(); passwords.verify = originalVerify; }
  });
  test('device registration/listing/revocation invalidates related sessions only', async () => {
    const current = await login().expect(200); const identifier = randomUUID();
    const deviceSession = await login(identifier).expect(200); const secondDeviceSession = await login(identifier).expect(200);
    const devices = await get('/devices', current.body.sessionToken).expect(200); assert.equal(devices.body.length, 1); safe(devices.body, deviceSession.body.sessionToken);
    const deviceId = devices.body[0].id;
    await remove(`/devices/${deviceId}`, current.body.sessionToken).expect(200);
    await get('/me', deviceSession.body.sessionToken).expect(401); await get('/me', secondDeviceSession.body.sessionToken).expect(401); await get('/me', current.body.sessionToken).expect(200);
    await login(identifier).expect(401);
    const registration = await post('/devices', { identifier: randomUUID(), displayName: 'Browser fixture', platform: 'web' }).set('Authorization', `Bearer ${current.body.sessionToken}`).expect(200); assert.ok(registration.body.id);
  });
  test('tenant isolation prevents revoking another account sessions or devices', async () => {
    const victim = await login(randomUUID()).expect(200); const victimDevice = (await get('/devices', victim.body.sessionToken)).body[0].id;
    const attackerEmail = `other-${randomUUID()}@example.invalid`;
    await post('/auth/register', { email: attackerEmail, password }).expect(202);
    const attacker = await post('/auth/login', { email: attackerEmail, password }).expect(200);
    await remove(`/sessions/${victim.body.sessionId}`, attacker.body.sessionToken).expect(200);
    await remove(`/devices/${victimDevice}`, attacker.body.sessionToken).expect(200);
    await get('/me', victim.body.sessionToken).expect(200);
  });
  test('database errors are sanitized without credentials, SQL or stack traces', async () => {
    await pool.query('ALTER TABLE users RENAME TO users_temporarily_unavailable');
    try { const response = await login().expect(503); assert.deepEqual(response.body, { message: 'Service unavailable' }); }
    finally { await pool.query('ALTER TABLE users_temporarily_unavailable RENAME TO users'); }
  });
  test('real HTTP rate guard protects registration and login', async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(AccountMailer).useValue(mail).compile();
    const limitedApp = module.createNestApplication(); limitedApp.useGlobalFilters(new SafeErrors()); await limitedApp.init();
    try {
      for (let attempt = 0; attempt < 5; attempt++) await request(limitedApp.getHttpServer()).post('/auth/register').send({ email: address, password }).expect(202);
      const limited = await request(limitedApp.getHttpServer()).post('/auth/register').send({ email: address, password }).expect(429); assert.equal(limited.headers['retry-after'], '600');
      for (let attempt = 0; attempt < 15; attempt++) await request(limitedApp.getHttpServer()).post('/auth/login').send({ email: address, password: randomUUID() }).expect(401);
      await request(limitedApp.getHttpServer()).post('/auth/login').send({ email: address, password }).expect(429);
    } finally { await limitedApp.close(); }
  });
  test('sessions slide to 30 idle days but never outlive 365 days from sign-in', async () => {
    const token = (await login().expect(200)).body.sessionToken as string;
    const id = (await pool.query('SELECT id FROM sessions WHERE user_id=$1 ORDER BY created_at DESC LIMIT 1', [userId])).rows[0].id;
    await pool.query("UPDATE sessions SET created_at=now()-interval '20 days',last_seen_at=now()-interval '2 minutes',expires_at=now()+interval '10 days' WHERE id=$1", [id]);
    await get('/me', token).expect(200);
    const slid = (await pool.query("SELECT expires_at>now()+interval '29 days' AS ok FROM sessions WHERE id=$1", [id])).rows[0];
    assert.equal(slid.ok, true);
    await pool.query("UPDATE sessions SET created_at=now()-interval '364 days',last_seen_at=now()-interval '2 minutes',expires_at=now()+interval '1 hour' WHERE id=$1", [id]);
    await get('/me', token).expect(200);
    const capped = (await pool.query("SELECT expires_at<=created_at+interval '365 days' AS ok FROM sessions WHERE id=$1", [id])).rows[0];
    assert.equal(capped.ok, true);
    await pool.query("UPDATE sessions SET last_seen_at=now()-interval '31 days',expires_at=now()-interval '1 second' WHERE id=$1", [id]);
    await get('/me', token).expect(401);
  });
  test('successful logins never count toward the per-account lockout', async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(AccountMailer).useValue(mail).compile();
    const limitedApp = module.createNestApplication(); limitedApp.useGlobalFilters(new SafeErrors()); await limitedApp.init();
    try {
      for (let attempt = 0; attempt < 20; attempt++) await request(limitedApp.getHttpServer()).post('/auth/login').send({ email: address, password, signOutOtherSessions: true }).expect(200);
      for (let attempt = 0; attempt < 9; attempt++) await request(limitedApp.getHttpServer()).post('/auth/login').send({ email: address, password: randomUUID() }).expect(401);
      await request(limitedApp.getHttpServer()).post('/auth/login').send({ email: address, password, signOutOtherSessions: true }).expect(200);
    } finally { await limitedApp.close(); }
  });
});
