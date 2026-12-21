import 'reflect-metadata';
import {after,before,beforeEach,describe,test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,randomBytes} from 'node:crypto';
import {globalAgent} from 'node:http';
import {Pool} from 'pg';
import {Test} from '@nestjs/testing';
import type {INestApplication} from '@nestjs/common';
import request from 'supertest';
import {AppModule} from '../src/app.module';
import {SafeErrors} from '../src/auth/safe-errors';
import {digest} from '../src/auth/auth.service';
import {ObjectStorageProvider} from '../src/uploads/storage';
globalAgent.keepAlive=false;
describe('dashboard tenant isolation, accounting and generated scale',{concurrency:false},()=>{
 let app:INestApplication,pool:Pool,admin:Pool;
 const original=process.env.DATABASE_URL!,schema=`dashboard_test_${randomUUID().replaceAll('-','')}`;
 type Owner={id:string;token:string;session:string;device:string};let a:Owner,b:Owner;
 const signCalls:{key:string;version:string;ttl:number}[]=[];
 let signingBarrier:Promise<void>|null=null;let signingStarted:(()=>void)|null=null;
 before(async()=>{assert.ok(['localhost','127.0.0.1'].includes(new URL(original).hostname));admin=new Pool({connectionString:original});await admin.query(`CREATE SCHEMA ${schema}`);const url=new URL(original);url.searchParams.set('options',`-c search_path=${schema}`);process.env.DATABASE_URL=url.href;
  const {migrate}=await import('../../../scripts/migrate.mjs');assert.equal(await migrate(),24);pool=new Pool({connectionString:url.href});
  const m=await Test.createTestingModule({imports:[AppModule]}).overrideProvider(ObjectStorageProvider).useValue({identity:()=>({provider:'minio',binding:null,environment:'test'}),assertBinding:()=>{},createDownloadAuthorization:async(key:string,version:string,ttl:number)=>{signCalls.push({key,version,ttl});signingStarted?.();if(signingBarrier)await signingBarrier;return {method:'GET',url:'https://storage.example.invalid/opaque?versionId=fixture',expiresAt:new Date(Date.now()+ttl*1000).toISOString()};}}).compile();app=m.createNestApplication();app.useGlobalFilters(new SafeErrors());await app.init();});
 after(async()=>{await app?.close();await pool?.end();if(admin){await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);await admin.end();}process.env.DATABASE_URL=original;});
 async function owner():Promise<Owner>{const id=randomUUID(),token=randomBytes(32).toString('base64url'),session=randomUUID(),device=randomUUID();await pool.query("INSERT INTO users(id,email,email_normalized,password_hash) VALUES($1,$2,$2,'generated-unused')",[id,`${id}@example.invalid`]);await pool.query("INSERT INTO devices(id,user_id,device_identifier,display_name,platform) VALUES($1,$2,$3,'Generated fixture','other')",[device,id,device]);await pool.query("INSERT INTO sessions(id,user_id,token_hash,device_id,expires_at) VALUES($1,$2,$3,$4,now()+interval '1 day')",[session,id,digest(token),device]);await pool.query('INSERT INTO development_entitlements(user_id,quota_bytes) VALUES($1,100000000)',[id]);await pool.query("INSERT INTO manual_entitlements(user_id,quota_bytes,reason) VALUES($1,100000000,'GENERATED_TEST')",[id]);return{id,token,session,device};}
 beforeEach(async()=>{a=await owner();b=await owner();signCalls.length=0;signingBarrier=null;signingStarted=null;});
 const get=(path:string,o=a)=>request(app.getHttpServer()).get(path).set('Authorization',`Bearer ${o.token}`);
 const post=(path:string,o=a)=>request(app.getHttpServer()).post(path).set('Authorization',`Bearer ${o.token}`).send({});
 const del=(path:string,o=a)=>request(app.getHttpServer()).delete(path).set('Authorization',`Bearer ${o.token}`);
 async function asset(o:Owner,media='image',protectedState=true){const id=randomUUID();await pool.query(`INSERT INTO assets(id,user_id,device_id,media_type,expected_size_bytes,expected_checksum,storage_object_key,storage_version_id,verified_size_bytes,status,protected_at) VALUES($1,$2,$3,$4,100,$5,$6,$7,$8,$9,$10)`,[id,o.id,o.device,media,'a'.repeat(64),`generated/${randomUUID()}`,protectedState?'immutable-generated':null,protectedState?100:null,protectedState?'PROTECTED':'QUEUED',protectedState?new Date():null]);if(protectedState)await pool.query('UPDATE development_entitlements SET protected_bytes=protected_bytes+100 WHERE user_id=$1',[o.id]);return id;}
 async function reservation(o:Owner,status='QUEUED',expired=false){const id=await asset(o,'image',false),upload=randomUUID();await pool.query(`INSERT INTO upload_sessions(id,user_id,asset_id,idempotency_key,request_hash,status,expected_size_bytes,expected_checksum,expires_at) VALUES($1,$2,$3,$4,$5,$6,100,$5,now()+interval '${expired ? '-1 second' : '1 hour'}')`,[upload,o.id,id,randomUUID(),'a'.repeat(64),status]);await pool.query('UPDATE development_entitlements SET reserved_bytes=reserved_bytes+100 WHERE user_id=$1',[o.id]);return{asset:id,upload};}
 test('unauthenticated control endpoints are rejected',async()=>{for(const path of ['/assets','/storage/summary','/backup/summary'])await request(app.getHttpServer()).get(path).expect(401);await request(app.getHttpServer()).post(`/assets/${randomUUID()}/download`).send({}).expect(401);});
 test('inventory filters protected records and returns only allowlisted metadata',async()=>{await asset(a);await asset(a,'video');await asset(a,'test');await asset(a,'image',false);const foreign=await asset(b);const r=await get('/assets?mediaType=image&limit=1').expect(200);assert.equal(r.body.items.length,1);assert.notEqual(r.body.items[0].id,foreign);assert.equal(r.body.nextCursor,null);assert.deepEqual(Object.keys(r.body.items[0]).sort(),['captureDate','device','durationSeconds','id','mediaType','protectedAt','sizeBytes','status','storageTier','thumbnailKey']);assert.equal(r.body.items[0].storageTier,'HOT');assert.ok(!/storage_|checksum|token|password|https:/.test(JSON.stringify(r.body)));assert.match(r.headers['cache-control'],/no-store/);});
 test('library hides Live Photo sidecars, prefers saved edited renders, and excludes privacy-deleted items',async()=>{
  const still=await asset(a,'image'),motion=await asset(a,'video'),edited=await asset(a,'image'),deleted=await asset(a,'image');
  const manifest=randomUUID();
  await pool.query("INSERT INTO media_manifests(id,user_id,device_id,library_id,source_token,source_fingerprint,manifest_version,media_type,kind,policy,pixel_width,pixel_height) VALUES($1,$2,$3,$4,$5,$6,1,'image','LIVE_PHOTO','PRESERVE_ALL_AVAILABLE',100,100)",[manifest,a.id,a.device,randomUUID(),randomUUID(),'a'.repeat(64)]);
  for(const [ordinal,role,id]of [[0,'PRIMARY_STILL',still],[1,'PAIRED_VIDEO',motion],[2,'EDITED_RENDER',edited]] as [number,string,string][]){
   await pool.query("INSERT INTO media_manifest_resources(id,manifest_id,user_id,ordinal,role,resource_type,uti,required,class,expected_size,expected_sha256,asset_id) VALUES($1,$2,$3,$4,$5,$6,'public.data',true,$7,100,$8,$9)",[randomUUID(),manifest,a.id,ordinal,role,role==='PAIRED_VIDEO'?9:1,role==='EDITED_RENDER'?'EDITED':'ORIGINAL','a'.repeat(64),id]);
  }
  await pool.query('UPDATE assets SET privacy_deleted_at=now() WHERE id=$1',[deleted]);
  const images=(await get('/assets?mediaType=image').expect(200)).body.items.map((r:any)=>r.id);
  assert.deepEqual(images,[edited]);assert.equal((await get('/assets?mediaType=video').expect(200)).body.items.length,0);
 });
 test('wrong owner detail/download do not disclose existence',async()=>{const id=await asset(b);const missing=await get(`/assets/${randomUUID()}`).expect(404),foreign=await get(`/assets/${id}`).expect(404);assert.deepEqual(missing.body,foreign.body);await post(`/assets/${id}/download`).expect(404);assert.equal(signCalls.length,0);});
 test('cursor ownership and filter binding prevent cross tenant reuse',async()=>{await asset(b);await asset(b);const cursor=(await get('/assets?limit=1',b)).body.nextCursor;await get(`/assets?limit=1&cursor=${cursor}`).expect(400);await get(`/assets?mediaType=video&cursor=${cursor}`,b).expect(400);await get('/assets?cursor=malformed').expect(400);});
 test('bounded stable pagination has no duplicate or missing rows at equal timestamps',async()=>{for(let i=0;i<7;i++)await asset(a);await pool.query("UPDATE assets SET protected_at='2026-01-01 12:00:00.123456+00' WHERE user_id=$1",[a.id]);const ids:string[]=[];let cursor:string|null=null;do{const r=await get(`/assets?limit=2${cursor?`&cursor=${cursor}`:''}`).expect(200);ids.push(...r.body.items.map((x:{id:string})=>x.id));cursor=r.body.nextCursor;}while(cursor);assert.equal(ids.length,7);assert.equal(new Set(ids).size,7);for(const q of ['limit=0','limit=101','limit=1.5','mediaType=evil','userId=anything','limit=1&limit=2'])await get(`/assets?${q}`).expect(400);});
 test('storage counts and reservations are server derived and tenant isolated',async()=>{await asset(a);await asset(a,'video');await asset(a,'test');await reservation(a);await asset(b);const r=await get('/storage/summary').expect(200);assert.deepEqual(r.body,{quotaBytes:100000000,protectedBytes:300,reservedBytes:100,remainingBytes:99999600,overQuota:false,assetCount:3,photoCount:1,videoCount:1});await get(`/storage/summary?userId=${b.id}`).expect(200);assert.equal((await get('/storage/summary')).body.protectedBytes,300);const health=(await get('/backup/summary')).body;assert.equal(health.protectedAssetCount,3);assert.equal(health.activeUploads,1);assert.equal(health.activeDeviceCount,1);assert.ok(health.lastProtectedAt);});
 test('canceled reservations remain until expiry; concurrent summaries release once',async()=>{const retained=await reservation(a,'CANCELLED'),expired=await reservation(a,'CANCELLED',true);const results=await Promise.all([get('/storage/summary'),get('/storage/summary'),get('/storage/summary')]);for(const r of results){assert.equal(r.status,200);assert.equal(r.body.reservedBytes,100);}assert.equal((await pool.query('SELECT reservation_released_at FROM upload_sessions WHERE id=$1',[expired.upload])).rows[0].reservation_released_at!==null,true);assert.equal((await pool.query('SELECT reservation_released_at FROM upload_sessions WHERE id=$1',[retained.upload])).rows[0].reservation_released_at,null);});
 test('accounting mismatch fails closed with generic error',async()=>{await asset(a);await pool.query('UPDATE development_entitlements SET protected_bytes=0 WHERE user_id=$1',[a.id]);const r=await get('/storage/summary').expect(503);assert.deepEqual(r.body,{message:'Service unavailable'});});
 test('download signs only owned immutable protected object and changes no state',async()=>{const id=await asset(a),queued=await asset(a,'image',false);await post(`/assets/${queued}/download`).expect(409);await post(`/assets/${id}/download`).send({objectKey:'foreign'}).expect(400);const row=(await pool.query('SELECT * FROM assets WHERE id=$1',[id])).rows[0];const r=await post(`/assets/${id}/download`).expect(200);assert.deepEqual(signCalls,[{key:row.storage_object_key,version:row.storage_version_id,ttl:60}]);assert.ok(!JSON.stringify(r.body).includes(process.env.S3_SECRET_ACCESS_KEY!));assert.deepEqual((await pool.query('SELECT * FROM assets WHERE id=$1',[id])).rows[0],row);});
 test('revoked and expired sessions cannot obtain new download authorizations',async()=>{const id=await asset(a);await pool.query('UPDATE sessions SET revoked_at=now() WHERE id=$1',[a.session]);await post(`/assets/${id}/download`).expect(401);await pool.query("UPDATE sessions SET revoked_at=NULL,expires_at=now()-interval '1 second' WHERE id=$1",[a.session]);await post(`/assets/${id}/download`).expect(401);assert.equal(signCalls.length,0);});
 test('download authorization and revocation serialize under the same user lock',async()=>{
  const id=await asset(a);let release!:()=>void;signingBarrier=new Promise<void>(resolve=>{release=resolve;});
  const started=new Promise<void>(resolve=>{signingStarted=resolve;});
  const authorization=post(`/assets/${id}/download`).then(r=>r);
  await started;let revoked=false;const revoke=del(`/sessions/${a.session}`).then(r=>{revoked=true;return r;});
  await new Promise(resolve=>setTimeout(resolve,30));assert.equal(revoked,false);
  release();assert.equal((await authorization).status,200);assert.equal((await revoke).status,200);
  await post(`/assets/${id}/download`).expect(401);
 });
 test('foreign device/session revocation is inert and own device retains protected media',async()=>{const id=await asset(a);await del(`/devices/${b.device}`).expect(200);await del(`/sessions/${b.session}`).expect(200);assert.equal((await get('/me',b)).status,200);await del(`/devices/${a.device}`).expect(200);await get('/assets').expect(401);assert.equal((await pool.query('SELECT status FROM assets WHERE id=$1',[id])).rows[0].status,'PROTECTED');assert.equal((await pool.query('SELECT protected_bytes FROM development_entitlements WHERE user_id=$1',[a.id])).rows[0].protected_bytes,'100');});
 for(const count of [1000,10000,100000])test(`generated PostgreSQL ${count} assets first and deep keyset timings`,async()=>{
  await pool.query(`INSERT INTO assets(id,user_id,device_id,media_type,expected_size_bytes,expected_checksum,storage_object_key,storage_version_id,verified_size_bytes,status,protected_at)
   SELECT gen_random_uuid(),$1,$2,CASE WHEN n%5=0 THEN 'video' ELSE 'image' END,100,$3,'scale/'||gen_random_uuid(),'generated-metadata-only',100,'PROTECTED',timestamp '2026-01-01'+n*interval '1 microsecond' FROM generate_series(1,$4) n`,[a.id,a.device,'a'.repeat(64),count]);
  await pool.query('UPDATE development_entitlements SET protected_bytes=$2 WHERE user_id=$1',[a.id,count*100]);await pool.query('ANALYZE assets');
  // OFFSET is used only to choose a deep test fixture, never in the application.
  const anchor=(await pool.query("SELECT id FROM assets WHERE user_id=$1 ORDER BY protected_at DESC,id DESC OFFSET $2 LIMIT 1",[a.id,Math.floor(count*.9)])).rows[0].id;
  const cursor=Buffer.from(JSON.stringify({v:1,id:anchor,media:null})).toString('base64url');const timings:number[]=[];
  for(const path of ['/assets?limit=50',`/assets?limit=50&cursor=${cursor}`,'/assets?mediaType=image&limit=50','/assets?mediaType=video&limit=50']){const start=performance.now();const r=await get(path).expect(200);timings.push(Number((performance.now()-start).toFixed(3)));assert.equal(r.body.items.length,50);}
  const plan=await pool.query("EXPLAIN (ANALYZE,FORMAT JSON) SELECT id FROM assets WHERE user_id=$1 AND status='PROTECTED' ORDER BY protected_at DESC,id DESC LIMIT 50",[a.id]);assert.match(JSON.stringify(plan.rows),/Index/);
  console.log(JSON.stringify({generatedAssets:count,httpMs:{first:timings[0],deep:timings[1],photos:timings[2],videos:timings[3]},firstQueryMs:plan.rows[0]['QUERY PLAN'][0]['Execution Time']}));
 });
});
