import {PayloadTooLargeException} from '@nestjs/common';
import {randomUUID} from 'node:crypto';
import {attemptDecision,maximumUploadAttempts,uploadAttemptKey,type AttemptSession} from '../src/media-manifests/upload-attempts';
import {capture} from '../src/media-manifests/input';
import {uploadInput,maxMultipartBytes} from '../src/uploads/input';

const session=(change:Partial<AttemptSession>={}):AttemptSession=>({status:'UPLOADING',last_error_code:null,transfer_mode:'multipart',completed_version_id:null,lapsed:false,leased:false,...change});
describe('manifest resource upload attempts',()=>{
 test('first attempt keeps the resource ID; later attempts are distinct, stable UUIDs',()=>{
  const id=randomUUID(),keys=Array.from({length:maximumUploadAttempts},(_,n)=>uploadAttemptKey(id,n));
  expect(keys[0]).toBe(id);expect(new Set(keys).size).toBe(maximumUploadAttempts);
  for(const key of keys.slice(1))expect(key).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  expect(uploadAttemptKey(id,3)).toBe(uploadAttemptKey(id.toUpperCase(),3));
  expect(()=>uploadAttemptKey(id,maximumUploadAttempts)).toThrow();expect(()=>uploadAttemptKey(id,-1)).toThrow();
 });
 test('live, protected and verifying attempts are reused',()=>{
  expect(attemptDecision(undefined)).toBe('USE');
  for(const status of ['QUEUED','UPLOADING','UPLOADED','VERIFYING','PROTECTED'])expect(attemptDecision(session({status}))).toBe('USE');
  expect(attemptDecision(session({status:'PROTECTED',lapsed:true}))).toBe('USE');
  expect(attemptDecision(session({status:'FAILED',lapsed:true,leased:true}))).toBe('USE');
 });
 test('a storage outage keeps the attempt so verification can simply run again',()=>{
  expect(attemptDecision(session({status:'FAILED',last_error_code:'STORAGE_UNAVAILABLE',completed_version_id:'v1'}))).toBe('USE');
 });
 test('expired and cancelled attempts are skipped',()=>{
  for(const status of ['EXPIRED','CANCELLED'])expect(attemptDecision(session({status}))).toBe('SKIP');
  expect(attemptDecision(session({status:'UPLOADING',lapsed:true}))).toBe('SKIP');
 });
 test('a completed object that failed integrity checks is retired',()=>{
  for(const code of ['SIZE_MISMATCH','CHECKSUM_MISMATCH','OBJECT_MISSING','IMMUTABILITY_UNAVAILABLE'])expect(attemptDecision(session({status:'FAILED',last_error_code:code,completed_version_id:'v1'}))).toBe('RETIRE');
  expect(attemptDecision(session({status:'FAILED',last_error_code:'CHECKSUM_MISMATCH',completed_version_id:null}))).toBe('USE');
 });
});
describe('large file limits',()=>{
 const sha='a'.repeat(64);
 afterEach(()=>{delete process.env.MULTIPART_MAX_BYTES;});
 test('the server accepts the same 10 GiB per file as the iOS app by default',()=>{
  expect(maxMultipartBytes()).toBe(10*1024**3);
  expect(uploadInput({media_type:'video',expected_size_bytes:10*1024**3,checksum_sha256:sha,multipart:true}).size).toBe(10*1024**3);
  expect(capture({sourceFingerprint:sha,expectedSize:10*1024**3,expectedSha256:sha}).expectedSize).toBe(10*1024**3);
 });
 test('a file over the configured limit is reported as FILE_TOO_LARGE, not a malformed request',()=>{
  process.env.MULTIPART_MAX_BYTES=String(1024**3);
  for(const attempt of [()=>uploadInput({media_type:'video',expected_size_bytes:1024**3+1,checksum_sha256:sha,multipart:true}),()=>capture({sourceFingerprint:sha,expectedSize:1024**3+1,expectedSha256:sha})]){
   try{attempt();throw new Error('expected rejection');}catch(error){expect(error).toBeInstanceOf(PayloadTooLargeException);expect((error as PayloadTooLargeException).getResponse()).toMatchObject({code:'FILE_TOO_LARGE',maximumBytes:1024**3});}
  }
 });
});
