import 'reflect-metadata';
import {before,after,beforeEach,describe,test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,randomBytes,createHash} from 'node:crypto';
import pg from 'pg';
import {Test} from '@nestjs/testing';
import request from 'supertest';
import {AppModule} from '../src/app.module';
import {AccountMailer,MemoryAccountMailer} from '../src/auth/mail';
import {AuthRateLimit} from '../src/auth/rate-limit';
import {ObjectStorageProvider} from '../src/uploads/storage';

class GeneratedStorage extends ObjectStorageProvider{identity(){return{provider:'minio' as const,binding:null,environment:'test' as const};}async isHealthy(){return true;}async createUploadAuthorization():Promise<any>{throw new Error('unused');}async createDownloadAuthorization():Promise<any>{throw new Error('unused');}async verifyObject():Promise<any>{throw new Error('unused');}}

describe('ACL-006 automatic backup policy endpoint',{concurrency:false},()=>{
 const saved={...process.env},original=process.env.DATABASE_URL!,schema='automatic_'+randomUUID().replaceAll('-','');
 let root:pg.Pool,pool:pg.Pool,app:any,initialBlocked:boolean|undefined;
 async function customer(){const id=randomUUID(),email=id+'@example.invalid',device=randomUUID(),raw=randomBytes(32).toString('base64url');await pool.query("INSERT INTO users(id,email,email_normalized,password_hash,email_verified_at) VALUES($1,$2,$2,'generated-hash',now())",[id,email]);await pool.query("INSERT INTO devices(id,user_id,device_identifier,display_name,platform) VALUES($1,$2,$3,'Generated','ios')",[device,id,device]);await pool.query("INSERT INTO sessions(id,user_id,device_id,token_hash,expires_at) VALUES($1,$2,$3,$4,now()+interval '1 day')",[randomUUID(),id,device,createHash('sha256').update(raw).digest('hex')]);return{id,token:raw};}
 const ask=(token?:string)=>{const r=request(app.getHttpServer()).get('/backup/automatic');return token?r.set('Authorization','Bearer '+token):r;};
 before(async()=>{assert.notEqual(process.env.NODE_ENV,'production');assert.ok(['127.0.0.1','localhost'].includes(new URL(original).hostname));root=new pg.Pool({connectionString:original});await root.query('CREATE SCHEMA '+schema);const url=new URL(original);url.searchParams.set('options','-c search_path='+schema);process.env.DATABASE_URL=url.href;process.env.NODE_ENV='test';process.env.APP_ENV='test';process.env.BETA_ENABLED='false';const{migrate}=await import('../../../scripts/migrate.mjs');assert.equal(await migrate(),21);assert.equal(await migrate(),0);pool=new pg.Pool({connectionString:url.href});initialBlocked=(await pool.query("SELECT blocked FROM beta_switches WHERE name='automatic_backup'")).rows[0]?.blocked;
  const module=await Test.createTestingModule({imports:[AppModule]}).overrideProvider(ObjectStorageProvider).useValue(new GeneratedStorage()).overrideProvider(AccountMailer).useValue(new MemoryAccountMailer()).overrideGuard(AuthRateLimit).useValue({canActivate:()=>true}).compile();
  app=module.createNestApplication({logger:false});await app.init();});
 beforeEach(async()=>{process.env.AUTOMATIC_BACKUP_ENABLED='true';await pool.query("UPDATE beta_switches SET blocked=false WHERE name='automatic_backup'");});
 after(async()=>{await app?.close();await pool?.end();await root.query('DROP SCHEMA IF EXISTS '+schema+' CASCADE');await root.end();for(const k of Object.keys(process.env))if(!(k in saved))delete process.env[k];Object.assign(process.env,saved);});

 test('migration adds the kill switch blocked',()=>assert.equal(initialBlocked,true));
 test('requires a signed-in session',async()=>{await ask().expect(401);await ask('x'.repeat(43)).expect(401);});
 test('available when configured, switch open and the plan has room',async()=>{const u=await customer();const r=await ask(u.token).expect(200);assert.equal(r.body.enabled,true);assert.equal(r.body.reason,'AVAILABLE');assert.equal(r.body.maxItemsPerPass,200);assert.equal(r.headers['cache-control']?.includes('no-store'),true);});
 test('environment flag off disables it for everyone',async()=>{const u=await customer();process.env.AUTOMATIC_BACKUP_ENABLED='false';const r=await ask(u.token).expect(200);assert.deepEqual([r.body.enabled,r.body.reason],[false,'DISABLED']);});
 test('kill switch pauses every device without an app update',async()=>{const a=await customer(),b=await customer();await pool.query("UPDATE beta_switches SET blocked=true WHERE name='automatic_backup'");for(const u of [a,b]){const r=await ask(u.token).expect(200);assert.deepEqual([r.body.enabled,r.body.reason],[false,'PAUSED']);}await pool.query("DELETE FROM beta_switches WHERE name='automatic_backup'");assert.equal((await ask(a.token).expect(200)).body.reason,'PAUSED');await pool.query("INSERT INTO beta_switches(name,blocked) VALUES('automatic_backup',false)");});
 test('a full plan stops automatic queueing and never changes stored data',async()=>{const u=await customer();await ask(u.token).expect(200);const q=(await pool.query('SELECT quota_bytes FROM development_entitlements WHERE user_id=$1',[u.id])).rows[0];assert.ok(q);await pool.query('UPDATE development_entitlements SET protected_bytes=quota_bytes WHERE user_id=$1',[u.id]);const r=await ask(u.token).expect(200);assert.deepEqual([r.body.enabled,r.body.reason],[false,'QUOTA_FULL']);const after=(await pool.query('SELECT protected_bytes,quota_bytes FROM development_entitlements WHERE user_id=$1',[u.id])).rows[0];assert.equal(after.protected_bytes,after.quota_bytes);});
 test('the answer carries no account or storage identifiers',async()=>{const u=await customer();const r=await ask(u.token).expect(200);assert.deepEqual(Object.keys(r.body).sort(),['enabled','maxItemsPerPass','maxPreparedBytes','minimumBatteryPercent','reason']);assert.ok(!JSON.stringify(r.body).includes(u.id));});
});
