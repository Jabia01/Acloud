import {Logger} from '@nestjs/common';
import {createHash} from 'node:crypto';
import {AbortMultipartUploadCommand,CompleteMultipartUploadCommand,GetObjectCommand,RestoreObjectCommand,CreateMultipartUploadCommand,DeleteObjectCommand,GetBucketAclCommand,HeadObjectCommand,ListObjectVersionsCommand,PutObjectCommand,S3Client,UploadPartCommand,type StorageClass} from '@aws-sdk/client-s3';
import {fixedParts as parts} from '../uploads/chunks';
import {archiveBinding,type ArchiveConfig,type ArchiveProvider} from './config';
export class ArchiveIntegrityError extends Error{constructor(){super('Archive integrity mismatch');}}
export type ArchiveIdentity={provider:ArchiveProvider;binding:string;environment:string};
export type ArchivePut={sizeBytes:number;sha256:string};
// ACL-007 archive bucket. put() hashes every byte it sends and refuses to finish
// an object whose size or SHA-256 differs from what the caller expects.
export abstract class ArchiveStore{
 abstract identity():ArchiveIdentity|null;
 abstract put(key:string,source:AsyncIterable<Uint8Array>,expectedSize:number,expectedSha256:string):Promise<ArchivePut>;
 abstract head(key:string):Promise<{sizeBytes:number}|null>;
 abstract delete(key:string):Promise<void>;
 // ACL-007 step 2. Cold objects must be restored by the provider before they can be read.
 abstract requestRestore(key:string):Promise<void>;
 abstract restoreState(key:string):Promise<'READY'|'PENDING'|'MISSING'>;
 abstract read(key:string):Promise<{sizeBytes:number;body:AsyncIterable<Uint8Array>}>;
 assertBinding(provider:string,binding:string){const id=this.identity();if(!id||id.provider!==provider||id.binding!==binding)throw new Error('Archive binding mismatch');}
}
// Used when ARCHIVE_COPY_ENABLED is not true: nothing can be copied or removed.
export class DisabledArchiveStore extends ArchiveStore{
 identity(){return null;}
 async put():Promise<ArchivePut>{throw new Error('Archive unavailable');}
 async head():Promise<{sizeBytes:number}|null>{throw new Error('Archive unavailable');}
 async delete():Promise<void>{throw new Error('Archive unavailable');}
 async requestRestore():Promise<void>{throw new Error('Archive unavailable');}
 async restoreState():Promise<'READY'|'PENDING'|'MISSING'>{throw new Error('Archive unavailable');}
 async read():Promise<{sizeBytes:number;body:AsyncIterable<Uint8Array>}>{throw new Error('Archive unavailable');}
}
export const ARCHIVE_PART_BYTES=64*1024*1024;
const md5=(b:Buffer)=>createHash('md5').update(b).digest('base64');
const sha=(b:Buffer)=>createHash('sha256').update(b).digest('base64');
export class S3ArchiveStore extends ArchiveStore{
 private readonly logger=new Logger(S3ArchiveStore.name);private client:S3Client;private privateChecked=0;
 constructor(private readonly config:ArchiveConfig){super();this.client=new S3Client({endpoint:config.endpoint,region:config.region,forcePathStyle:true,maxAttempts:3,credentials:{accessKeyId:config.keyId,secretAccessKey:config.secret},requestChecksumCalculation:'WHEN_REQUIRED',responseChecksumValidation:'WHEN_REQUIRED'});}
 onModuleDestroy(){this.client.destroy();}
 identity(){return{provider:this.config.provider,binding:archiveBinding(this.config),environment:this.config.environment};}
 private async send(command:any,timeout=60000){return this.client.send(command,{abortSignal:AbortSignal.timeout(timeout)}) as Promise<any>;}
 // Same rule as the hot bucket: owner-only grants. Re-checked at most every 10 minutes.
 private async ensurePrivate(){if(this.config.provider==='minio'||Date.now()-this.privateChecked<600000)return;const acl=await this.send(new GetBucketAclCommand({Bucket:this.config.bucket}),10000);if(!acl.Owner?.ID||!acl.Grants?.length||acl.Grants.some((g:any)=>g.Grantee?.URI||g.Grantee?.ID!==acl.Owner.ID))throw new Error('Private archive bucket required');this.privateChecked=Date.now();}
 private extra(){return this.config.storageClass?{StorageClass:this.config.storageClass as StorageClass}:{};}
 private aws(){return this.config.provider==='aws_deep_archive';}
 async put(key:string,source:AsyncIterable<Uint8Array>,expectedSize:number,expectedSha256:string):Promise<ArchivePut>{
  await this.ensurePrivate();const digest=createHash('sha256'),Bucket=this.config.bucket;let bytes=0,upload:string|undefined;const done:{PartNumber:number;ETag:string;ChecksumSHA256?:string}[]=[];
  try{
   for await(const part of parts(source,ARCHIVE_PART_BYTES)){
    bytes+=part.length;if(bytes>expectedSize)throw new ArchiveIntegrityError();digest.update(part);
    if(!upload&&bytes===expectedSize){// Whole object fits in one part: hash is final before anything is written.
     if(digest.copy().digest('hex')!==expectedSha256)throw new ArchiveIntegrityError();
     await this.send(new PutObjectCommand({Bucket,Key:key,Body:part,ContentLength:part.length,ContentMD5:md5(part),...(this.aws()?{ChecksumSHA256:sha(part)}:{}),ContentType:'application/octet-stream',...this.extra()}),30*60000);
     return{sizeBytes:bytes,sha256:expectedSha256};
    }
    upload??=(await this.send(new CreateMultipartUploadCommand({Bucket,Key:key,ContentType:'application/octet-stream',...(this.aws()?{ChecksumAlgorithm:'SHA256'}:{}),...this.extra()}))).UploadId;if(!upload)throw new Error('Archive upload unavailable');
    const n=done.length+1,r=await this.send(new UploadPartCommand({Bucket,Key:key,UploadId:upload,PartNumber:n,Body:part,ContentLength:part.length,ContentMD5:md5(part),...(this.aws()?{ChecksumSHA256:sha(part)}:{})}),30*60000);
    done.push({PartNumber:n,ETag:r.ETag,...(this.aws()?{ChecksumSHA256:r.ChecksumSHA256}:{})});
   }
   // Never complete an object whose bytes differ from the protected original.
   if(bytes!==expectedSize||digest.digest('hex')!==expectedSha256)throw new ArchiveIntegrityError();
   if(!upload){// Zero-byte file.
    await this.send(new PutObjectCommand({Bucket,Key:key,Body:Buffer.alloc(0),ContentLength:0,ContentMD5:md5(Buffer.alloc(0)),ContentType:'application/octet-stream',...this.extra()}));return{sizeBytes:0,sha256:expectedSha256};
   }
   await this.send(new CompleteMultipartUploadCommand({Bucket,Key:key,UploadId:upload,MultipartUpload:{Parts:done}}),10*60000);upload=undefined;
   return{sizeBytes:bytes,sha256:expectedSha256};
  }finally{if(upload)await this.send(new AbortMultipartUploadCommand({Bucket,Key:key,UploadId:upload})).catch(()=>this.logger.warn({code:'ARCHIVE_ABORT_FAILED'}));}
 }
 async head(key:string){await this.ensurePrivate();try{const h=await this.send(new HeadObjectCommand({Bucket:this.config.bucket,Key:key}),10000);if(typeof h.ContentLength!=='number')return null;if(this.config.storageClass&&this.aws()&&h.StorageClass!==this.config.storageClass)throw new Error('Archive storage class mismatch');return{sizeBytes:h.ContentLength};}catch(e:any){if(e?.$metadata?.httpStatusCode===404||e?.name==='NotFound')return null;throw e;}}
 // Removes every version under the exact key, so a versioned bucket keeps nothing behind.
 async delete(key:string){await this.ensurePrivate();const Bucket=this.config.bucket;let versions:{Key?:string;VersionId?:string}[]=[];try{const r=await this.send(new ListObjectVersionsCommand({Bucket,Prefix:key,MaxKeys:1000}),10000);versions=[...(r.Versions??[]),...(r.DeleteMarkers??[])].filter((v:any)=>v.Key===key);}catch(e:any){if(e?.$metadata?.httpStatusCode!==501&&e?.name!=='NotImplemented')throw e;}
  for(const v of versions)await this.send(new DeleteObjectCommand({Bucket,Key:key,VersionId:v.VersionId&&v.VersionId!=='null'?v.VersionId:undefined}),10000);
  if(!versions.length)await this.send(new DeleteObjectCommand({Bucket,Key:key}),10000);
 }
 // Bulk tier: cheapest, ready within 48 hours. A restore already running is fine.
 async requestRestore(key:string){if(this.config.provider==='minio')return;await this.ensurePrivate();try{await this.send(new RestoreObjectCommand({Bucket:this.config.bucket,Key:key,RestoreRequest:{Days:RESTORE_DAYS,...(this.aws()?{GlacierJobParameters:{Tier:'Bulk' as const}}:{})}}),30000);}catch(e:any){if(e?.name!=='RestoreAlreadyInProgress'&&e?.$metadata?.httpStatusCode!==409)throw e;}}
 async restoreState(key:string):Promise<'READY'|'PENDING'|'MISSING'>{await this.ensurePrivate();try{const h=await this.send(new HeadObjectCommand({Bucket:this.config.bucket,Key:key}),10000);if(this.config.provider==='minio')return'READY';return restoreHeaderReady(h.Restore)?'READY':'PENDING';}catch(e:any){if(e?.$metadata?.httpStatusCode===404||e?.name==='NotFound')return'MISSING';throw e;}}
 async read(key:string){await this.ensurePrivate();const o=await this.send(new GetObjectCommand({Bucket:this.config.bucket,Key:key}),6*60*60*1000);if(!o.Body||typeof o.ContentLength!=='number')throw new Error('Archive object unavailable');return{sizeBytes:o.ContentLength as number,body:o.Body as AsyncIterable<Uint8Array>};}
}
export const RESTORE_DAYS=7;
export function restoreHeaderReady(restore:string|undefined){return typeof restore==='string'&&/ongoing-request="false"/.test(restore);}
export function createArchiveStore(config:ArchiveConfig|null){return config?new S3ArchiveStore(config):new DisabledArchiveStore();}
