import {test} from 'node:test';import assert from 'node:assert/strict';import {createHash,randomUUID} from 'node:crypto';
import {archiveConfig,archiveBinding,archiveObjectKey} from '../src/archive/config';
import {S3ArchiveStore,DisabledArchiveStore,ArchiveIntegrityError,ARCHIVE_PART_BYTES,createArchiveStore} from '../src/archive/store';
const base={NODE_ENV:'test',ARCHIVE_COPY_ENABLED:'true',ARCHIVE_PROVIDER:'minio',ARCHIVE_S3_ENDPOINT:'http://localhost:9000',ARCHIVE_BUCKET:'generated-archive',ARCHIVE_ACCESS_KEY_ID:'generated',ARCHIVE_SECRET_ACCESS_KEY:'generated'} as NodeJS.ProcessEnv;
const live={NODE_ENV:'production',APP_ENV:'production',ARCHIVE_COPY_ENABLED:'true',ARCHIVE_PROVIDER:'ovh_cold_archive',ARCHIVE_ENVIRONMENT:'production',ARCHIVE_S3_ENDPOINT:'https://s3.eu-west-par.io.cloud.ovh.net',ARCHIVE_REGION:'eu-west-par',ARCHIVE_BUCKET:'acloud-archive',ARCHIVE_ACCESS_KEY_ID:'generated',ARCHIVE_SECRET_ACCESS_KEY:'generated',B2_BUCKET_NAME:'acloud-hot'} as NodeJS.ProcessEnv;
test('archive is off unless explicitly enabled',()=>{assert.equal(archiveConfig({} as NodeJS.ProcessEnv),null);assert.equal(archiveConfig({...base,ARCHIVE_COPY_ENABLED:'1'}),null);assert.ok(createArchiveStore(null) instanceof DisabledArchiveStore);assert.equal(new DisabledArchiveStore().identity(),null);});
test('local MinIO archive config parses',()=>{const c=archiveConfig(base)!;assert.equal(c.provider,'minio');assert.equal(c.environment,'test');assert.equal(c.storageClass,null);});
test('production OVHcloud archive config parses',()=>{const c=archiveConfig(live)!;assert.equal(c.provider,'ovh_cold_archive');assert.equal(c.endpoint,'https://s3.eu-west-par.io.cloud.ovh.net');assert.equal(c.storageClass,'DEEP_ARCHIVE');});
test('AWS fallback defaults to Deep Archive and pins the endpoint',()=>{const env={...live,ARCHIVE_PROVIDER:'aws_deep_archive',ARCHIVE_REGION:'eu-central-1',ARCHIVE_S3_ENDPOINT:'https://s3.eu-central-1.amazonaws.com'};assert.equal(archiveConfig(env)!.storageClass,'DEEP_ARCHIVE');assert.throws(()=>archiveConfig({...env,ARCHIVE_S3_ENDPOINT:'https://evil.example.com'}));assert.throws(()=>archiveConfig({...env,ARCHIVE_STORAGE_CLASS:'STANDARD'}));});
for(const [name,patch] of [
 ['MinIO in production',{ARCHIVE_PROVIDER:'minio',ARCHIVE_S3_ENDPOINT:'http://localhost:9000'}],
 ['plain http',{ARCHIVE_S3_ENDPOINT:'http://s3.eu-west-par.io.cloud.ovh.net'}],
 ['unknown host',{ARCHIVE_S3_ENDPOINT:'https://archive.example.com'}],
 ['endpoint with path',{ARCHIVE_S3_ENDPOINT:'https://s3.eu-west-par.io.cloud.ovh.net/bucket'}],
 ['credentials in URL',{ARCHIVE_S3_ENDPOINT:'https://a:b@s3.eu-west-par.io.cloud.ovh.net'}],
 ['same bucket as hot storage',{ARCHIVE_BUCKET:'acloud-hot'}],
 ['environment mismatch',{ARCHIVE_ENVIRONMENT:'staging'}],
 ['OVHcloud region without Cold Archive',{ARCHIVE_S3_ENDPOINT:'https://s3.gra.io.cloud.ovh.net',ARCHIVE_REGION:'gra'}],
 ['OVHcloud legacy bucket-level archive',{ARCHIVE_S3_ENDPOINT:'https://s3.rbx-archive.io.cloud.ovh.net',ARCHIVE_REGION:'rbx-archive'}],
 ['OVHcloud without the Cold Archive class',{ARCHIVE_STORAGE_CLASS:'STANDARD_IA'}],
 ['unknown provider',{ARCHIVE_PROVIDER:'public_bucket'}],
 ['missing secret',{ARCHIVE_SECRET_ACCESS_KEY:''}],
] as const)test('archive config fails closed: '+name,()=>assert.throws(()=>archiveConfig({...live,...patch} as NodeJS.ProcessEnv)));
test('development cannot point at a production archive',()=>{assert.throws(()=>archiveConfig({...base,ARCHIVE_ENVIRONMENT:'production'}));assert.throws(()=>archiveConfig({...base,ARCHIVE_PROVIDER:'ovh_cold_archive',ARCHIVE_S3_ENDPOINT:'https://s3.eu-west-par.io.cloud.ovh.net',ARCHIVE_REGION:'eu-west-par'}),/safeguards/);});
test('binding ignores credentials and keys are neutral',()=>{const c=archiveConfig(live)!;assert.equal(archiveBinding(c),archiveBinding({...c,keyId:'rotated',secret:'rotated'} as any));assert.notEqual(archiveBinding(c),archiveBinding({...c,bucket:'other'}));const id=randomUUID();assert.match(archiveObjectKey(id),new RegExp('^archive/[a-f0-9]{8}/'+id+'$'));assert.throws(()=>archiveObjectKey('../../etc'));});
function fakeStore(){const store=new S3ArchiveStore(archiveConfig(base)!) as any;const sent:string[]=[];store.client={send:async(cmd:any)=>{sent.push(cmd.constructor.name);if(cmd.constructor.name==='CreateMultipartUploadCommand')return{UploadId:'generated'};if(cmd.constructor.name==='UploadPartCommand')return{ETag:'"e"'};return{};},destroy(){}};return{store,sent};}
async function* chunks(b:Buffer){for(let i=0;i<b.length;i+=1<<20)yield b.subarray(i,i+(1<<20));}
const hex=(b:Buffer)=>createHash('sha256').update(b).digest('hex');
test('small file is written once only when its SHA-256 matches',async()=>{const b=Buffer.from('generated archive bytes');const ok=fakeStore();assert.deepEqual(await ok.store.put('archive/00000000/x',chunks(b),b.length,hex(b)),{sizeBytes:b.length,sha256:hex(b)});assert.deepEqual(ok.sent,['PutObjectCommand']);const bad=fakeStore();await assert.rejects(bad.store.put('k',chunks(b),b.length,'0'.repeat(64)),ArchiveIntegrityError);assert.deepEqual(bad.sent,[]);const long=fakeStore();await assert.rejects(long.store.put('k',chunks(b),b.length-1,hex(b)),ArchiveIntegrityError);assert.deepEqual(long.sent,[]);});
test('large file is aborted, never completed, on a hash mismatch',async()=>{const b=Buffer.alloc(ARCHIVE_PART_BYTES+5,7);const bad=fakeStore();await assert.rejects(bad.store.put('k',chunks(b),b.length,'0'.repeat(64)),ArchiveIntegrityError);assert.ok(bad.sent.includes('AbortMultipartUploadCommand'));assert.ok(!bad.sent.includes('CompleteMultipartUploadCommand'));const ok=fakeStore();await ok.store.put('k',chunks(b),b.length,hex(b));assert.deepEqual(ok.sent,['CreateMultipartUploadCommand','UploadPartCommand','UploadPartCommand','CompleteMultipartUploadCommand']);});
test('binding check refuses another archive',()=>{const{store}=fakeStore();const id=store.identity();store.assertBinding(id.provider,id.binding);assert.throws(()=>store.assertBinding(id.provider,'0'.repeat(64)));assert.throws(()=>store.assertBinding('aws_deep_archive',id.binding));});
