import 'reflect-metadata';import {describe,before,after,beforeEach,test} from 'node:test';import assert from 'node:assert/strict';import {randomUUID,randomBytes,createHash} from 'node:crypto';import {Pool} from 'pg';import {Test} from '@nestjs/testing';import request from 'supertest';import {AppModule} from '../src/app.module';import {ObjectStorageProvider,type VerificationResult} from '../src/uploads/storage';import {SafeErrors} from '../src/auth/safe-errors';import {AuthRateLimit} from '../src/auth/rate-limit';import {AccountMailer,MemoryAccountMailer} from '../src/auth/mail';import {uploadAttemptKey} from '../src/media-manifests/upload-attempts';
// Multipart session creation and cancellation never touch storage; any storage call fails the test.
class Storage extends ObjectStorageProvider{
 async createUploadAuthorization():Promise<never>{assert.fail('No storage call expected');}
 async getObjectMetadata():Promise<never>{assert.fail('No storage call expected');}
 async verifyObject():Promise<VerificationResult>{assert.fail('No storage call expected');}
 async createDownloadAuthorization():Promise<never>{assert.fail('No storage call expected');}
 async deleteObject(){assert.fail('No cloud deletion permitted');}
}
describe('manifest resource retry: isolated PostgreSQL, generated metadata, no storage',{concurrency:false},()=>{
 const original=process.env.DATABASE_URL!,schema=`manifest_retry_${randomUUID().replaceAll('-','')}`;let root:Pool,pool:Pool,app:any,token:string,user:string,device:string;
 const post=(path:string,b:any={})=>request(app.getHttpServer()).post(path).set('Authorization',`Bearer ${token}`).send(b);
 const session=async(id:string)=>(await pool.query('SELECT * FROM upload_sessions WHERE id=$1',[id])).rows[0];
 const reserved=async()=>Number((await pool.query('SELECT reserved_bytes FROM development_entitlements WHERE user_id=$1',[user])).rows[0].reserved_bytes);
 const bound=async(resource:string)=>(await pool.query('SELECT asset_id FROM media_manifest_resources WHERE id=$1',[resource])).rows[0].asset_id;
 async function manifest(size=100){
  const id=randomUUID(),resource=randomUUID(),fingerprint=createHash('sha256').update(randomBytes(32)).digest('hex'),sha=createHash('sha256').update(randomBytes(size)).digest('hex');
  await post('/media-manifests',{id,deviceId:device,libraryId:randomUUID(),sourceToken:randomUUID(),sourceFingerprint:fingerprint,manifestVersion:1,mediaType:'image',kind:'ORDINARY',policy:'PRESERVE_ALL_AVAILABLE',creationTime:null,modificationTime:null,pixelWidth:10,pixelHeight:10,durationSeconds:null,resources:[{id:resource,role:'PRIMARY_STILL',resourceType:1,uti:'public.jpeg'}]}).expect(201);
  await post(`/media-manifests/${id}/resources/${resource}/capture`,{sourceFingerprint:fingerprint,expectedSize:size,expectedSha256:sha}).expect(201);
  return{upload:()=>post(`/media-manifests/${id}/resources/${resource}/upload`,{sourceFingerprint:fingerprint}),resource,id};
 }
 before(async()=>{assert.notEqual(process.env.NODE_ENV,'production');assert.ok(['localhost','127.0.0.1'].includes(new URL(original).hostname));root=new Pool({connectionString:original});await root.query(`CREATE SCHEMA ${schema}`);const url=new URL(original);url.searchParams.set('options',`-c search_path=${schema}`);process.env.DATABASE_URL=url.href;const {migrate}=await import('../../../scripts/migrate.mjs');assert.equal(await migrate(),18);pool=new Pool({connectionString:url.href});const m=await Test.createTestingModule({imports:[AppModule]}).overrideProvider(ObjectStorageProvider).useValue(new Storage()).overrideProvider(AccountMailer).useValue(new MemoryAccountMailer()).overrideGuard(AuthRateLimit).useValue({canActivate:()=>true}).compile();app=m.createNestApplication();app.useGlobalFilters(new SafeErrors());await app.init();});
 beforeEach(async()=>{const email=`retry-${randomUUID()}@example.invalid`,password=randomUUID().repeat(2);await request(app.getHttpServer()).post('/auth/register').send({email,password}).expect(202);const login=(await request(app.getHttpServer()).post('/auth/login').send({email,password,device:{identifier:randomUUID(),displayName:'Generated fixture',platform:'ios'}}).expect(200)).body;token=login.sessionToken;user=login.user.id;device=(await pool.query('SELECT id FROM devices WHERE user_id=$1',[user])).rows[0].id;});
 after(async()=>{await app?.close();await pool?.end();await root?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);await root?.end();process.env.DATABASE_URL=original;});
 test('repeated upload calls for a live attempt return the same session',async()=>{
  const m=await manifest(),first=(await m.upload().expect(201)).body,again=(await m.upload().expect(201)).body;
  assert.equal(again.id,first.id);assert.equal((await session(first.id)).idempotency_key,m.resource);assert.equal(await reserved(),100);
 });
 test('retry after a failed integrity check cancels that attempt, frees its space and starts a new one',async()=>{
  const m=await manifest(),first=(await m.upload().expect(201)).body;
  await pool.query("UPDATE upload_sessions SET status='FAILED',last_error_code='CHECKSUM_MISMATCH',completed_version_id='generated-version' WHERE id=$1",[first.id]);
  await pool.query("UPDATE assets SET status='FAILED' WHERE id=$1",[first.assetId]);
  const second=(await m.upload().expect(201)).body;
  assert.notEqual(second.id,first.id);assert.equal(second.status,'QUEUED');assert.equal((await session(second.id)).idempotency_key,uploadAttemptKey(m.resource,1));
  const old=await session(first.id);assert.equal(old.status,'CANCELLED');assert.ok(old.reservation_released_at,'failed attempt released immediately');
  assert.equal(await reserved(),100,'only the new attempt holds space');assert.equal(await bound(m.resource),second.assetId);
  assert.equal((await m.upload().expect(201)).body.id,second.id);
 });
 test('retry after the upload window expired starts a new attempt',async()=>{
  const m=await manifest(),first=(await m.upload().expect(201)).body;
  await pool.query("UPDATE upload_sessions SET expires_at=now()-interval '1 minute' WHERE id=$1",[first.id]);
  const second=(await m.upload().expect(201)).body;
  assert.notEqual(second.id,first.id);assert.equal((await session(first.id)).status,'EXPIRED');assert.equal(await reserved(),100);assert.equal(await bound(m.resource),second.assetId);
 });
 test('a cancelled attempt is replaced, and a verification outage is not',async()=>{
  const m=await manifest(),first=(await m.upload().expect(201)).body;
  await request(app.getHttpServer()).delete(`/uploads/${first.id}`).set('Authorization',`Bearer ${token}`).expect(200);
  const second=(await m.upload().expect(201)).body;assert.notEqual(second.id,first.id);
  await pool.query("UPDATE upload_sessions SET status='FAILED',last_error_code='STORAGE_UNAVAILABLE',completed_version_id='generated-version' WHERE id=$1",[second.id]);
  assert.equal((await m.upload().expect(201)).body.id,second.id,'storage outage keeps the uploaded object for re-verification');
 });
 test('a protected attempt is never replaced',async()=>{
  const m=await manifest(),first=(await m.upload().expect(201)).body;
  await pool.query("UPDATE upload_sessions SET status='PROTECTED',expires_at=now()-interval '1 minute',reservation_released_at=now() WHERE id=$1",[first.id]);
  await pool.query("UPDATE development_entitlements SET reserved_bytes=0 WHERE user_id=$1",[user]);
  assert.equal((await m.upload().expect(201)).body.id,first.id);assert.equal(await bound(m.resource),first.assetId);
 });
 test('an oversized resource is refused at capture with FILE_TOO_LARGE',async()=>{
  process.env.MULTIPART_MAX_BYTES='1000';
  try{const m=await manifest(500);await m.upload().expect(201);
   const id=randomUUID(),resource=randomUUID(),sha='c'.repeat(64),fingerprint='d'.repeat(64);
   await post('/media-manifests',{id,deviceId:device,libraryId:randomUUID(),sourceToken:randomUUID(),sourceFingerprint:fingerprint,manifestVersion:1,mediaType:'image',kind:'ORDINARY',policy:'PRESERVE_ALL_AVAILABLE',creationTime:null,modificationTime:null,pixelWidth:10,pixelHeight:10,durationSeconds:null,resources:[{id:resource,role:'PRIMARY_STILL',resourceType:1,uti:'public.jpeg'}]}).expect(201);
   const refused=await post(`/media-manifests/${id}/resources/${resource}/capture`,{sourceFingerprint:fingerprint,expectedSize:1001,expectedSha256:sha}).expect(413);
   assert.equal(refused.body.code,'FILE_TOO_LARGE');assert.equal(refused.body.maximumBytes,1000);
  }finally{delete process.env.MULTIPART_MAX_BYTES;}
 });
});
