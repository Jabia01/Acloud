import {Inject,Injectable,Logger,Optional} from '@nestjs/common';
import {randomUUID} from 'node:crypto';
import type {PoolClient} from 'pg';
import {DatabaseService} from '../database.service';
import {ObjectStorageProvider} from '../uploads/storage';
import {DurableJobs,type DurableJob} from '../hardening/jobs';
import {ObservabilityService} from '../hardening/observability';
import {ArchiveStore,ArchiveIntegrityError} from './store';
import {archiveObjectKey} from './config';
type Q={query(sql:string,values?:unknown[]):Promise<{rows:any[];rowCount:number|null}>};
export const ARCHIVE_MAX_ATTEMPTS=8;
const LEASE_SECONDS=6*60*60;
// ACL-007 step 1: a verified cold-archive copy of every protected file.
// Nothing here removes or changes the hot (B2) object.
@Injectable() export class ArchiveService{
 private readonly logger=new Logger(ArchiveService.name);
 constructor(@Inject(DatabaseService)private db:DatabaseService,@Inject(ObjectStorageProvider)private storage:ObjectStorageProvider,@Inject(ArchiveStore)private archive:ArchiveStore,@Inject(DurableJobs)private jobs:DurableJobs,@Optional()@Inject(ObservabilityService)private obs?:ObservabilityService){}
 // Strict switch: the row must exist and be open, in every environment.
 async open(name:'archive_copy'='archive_copy',c?:PoolClient){const q:Q=c??this.db;const r=(await q.query('SELECT blocked FROM beta_switches WHERE name=$1',[name])).rows[0];return!!r&&r.blocked===false;}
 private available(){return!!this.archive.identity();}
 private eligible(alias:string){return`${alias}.status='PROTECTED' AND ${alias}.privacy_deleted_at IS NULL AND ${alias}.storage_version_id IS NOT NULL AND ${alias}.storage_version_id<>'null' AND ${alias}.verified_size_bytes IS NOT NULL AND ${alias}.expected_checksum IS NOT NULL AND EXISTS(SELECT 1 FROM users u WHERE u.id=${alias}.user_id AND u.status='ACTIVE' AND u.privacy_state='ACTIVE') AND NOT EXISTS(SELECT 1 FROM deletion_requests r WHERE r.user_id=${alias}.user_id AND r.state IN('COOLDOWN','IN_PROGRESS','FAILED_REVIEW','DELETED')) AND NOT EXISTS(SELECT 1 FROM account_deletion_tombstones t WHERE t.user_id=${alias}.user_id)`;}
 // Finds protected files that still need a copy and queues one job per file.
 async sweep(limit=200){await this.recheckDeleted();if(!this.available()||!await this.open())return{queued:0};
  const rows=(await this.db.query(`SELECT a.id,a.user_id FROM assets a WHERE ${this.eligible('a')} AND NOT EXISTS(SELECT 1 FROM archive_copies x WHERE x.asset_id=a.id AND (x.state IN('VERIFIED','DELETED','FAILED') OR (x.state='COPYING' AND x.lease_until>now()))) ORDER BY a.protected_at NULLS LAST,a.id LIMIT $1`,[Math.min(Math.max(limit,1),1000)])).rows;
  const slot=Math.floor(Date.now()/3600000);for(const r of rows)await this.jobs.enqueue('ARCHIVE_COPY',r.id+':'+slot,{userId:r.user_id,assetId:r.id});
  return{queued:rows.length};}
 private async audit(c:Q,action:string,assetId:string,correlation:string,outcome:string){await c.query("INSERT INTO security_audit(id,actor_type,action,target_type,target_id,correlation_id,outcome) VALUES($1,'WORKER',$2,'asset',$3,$4,$5)",[randomUUID(),action,assetId,correlation,outcome]);}
 // Copies one protected file. Marks it VERIFIED only when the bytes sent match the
 // protected original's size and SHA-256 and the archive reports the same size.
 async copy(userId:string,assetId:string,job?:Pick<DurableJob,'id'>){
  if(!this.available()||!await this.open())return{state:'SKIPPED' as const};
  const id=this.archive.identity()!,lease=randomUUID(),correlation=job?.id??lease;
  const claim=await this.db.transaction(async c=>{
   await c.query('SELECT id FROM users WHERE id=$1 FOR SHARE',[userId]);
   const a=(await c.query(`SELECT a.* FROM assets a WHERE a.id=$1 AND a.user_id=$2 AND ${this.eligible('a')} FOR SHARE`,[assetId,userId])).rows[0];if(!a)return null;
   const existing=(await c.query('SELECT * FROM archive_copies WHERE asset_id=$1 FOR UPDATE',[assetId])).rows[0];
   if(existing&&(existing.state!=='COPYING'||existing.lease_until&&new Date(existing.lease_until)>new Date()))return null;
   if(existing&&existing.attempts>=ARCHIVE_MAX_ATTEMPTS){await c.query("UPDATE archive_copies SET state='FAILED',lease_id=NULL,lease_until=NULL,updated_at=now() WHERE id=$1",[existing.id]);await this.audit(c,'ARCHIVE_COPY',assetId,correlation,'FAILED');return{failed:true} as const;}
   const key=archiveObjectKey(assetId);
   if(existing)await c.query("UPDATE archive_copies SET attempts=attempts+1,lease_id=$2,lease_until=now()+$3*interval '1 second',provider=$4,binding=$5,source_version_id=$6,updated_at=now() WHERE id=$1",[existing.id,lease,LEASE_SECONDS,id.provider,id.binding,a.storage_version_id]);
   else await c.query("INSERT INTO archive_copies(id,asset_id,user_id,provider,binding,object_key,source_version_id,size_bytes,sha256,attempts,lease_id,lease_until) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,1,$10,now()+$11*interval '1 second')",[randomUUID(),assetId,userId,id.provider,id.binding,key,a.storage_version_id,a.verified_size_bytes,a.expected_checksum,lease,LEASE_SECONDS]);
   await this.audit(c,'ARCHIVE_COPY',assetId,correlation,'REQUESTED');
   return{asset:a,key};
  });
  if(!claim)return{state:'SKIPPED' as const};
  if('failed' in claim){await this.obs?.emit('ARCHIVE_COPY_FAILED','WARNING',{count:1}).catch(()=>{});return{state:'FAILED' as const};}
  const{asset,key}=claim,size=Number(asset.verified_size_bytes);
  let code:string|null=null;
  try{
   this.storage.assertBinding(asset.storage_provider,asset.storage_binding);
   const read=await this.storage.readObject(asset.storage_object_key,asset.storage_version_id);
   if(read.sizeBytes!==size)throw new ArchiveIntegrityError();
   await this.archive.put(key,read.body,size,asset.expected_checksum);
   const head=await this.archive.head(key);if(!head||head.sizeBytes!==size)throw new ArchiveIntegrityError();
  }catch(e){code=e instanceof ArchiveIntegrityError?'INTEGRITY_MISMATCH':'ARCHIVE_UNAVAILABLE';this.logger.warn({code:'ARCHIVE_COPY_FAILED',reason:code});}
  if(code){
   if(code==='INTEGRITY_MISMATCH')await this.archive.delete(key).catch(()=>{});
   await this.db.query("UPDATE archive_copies SET last_error_code=$3,lease_id=NULL,lease_until=NULL,updated_at=now() WHERE asset_id=$1 AND lease_id=$2 AND state='COPYING'",[assetId,lease,code]);
   if(code==='INTEGRITY_MISMATCH')await this.obs?.emit('ARCHIVE_INTEGRITY_ISSUE','CRITICAL',{count:1}).catch(()=>{});
   throw new Error('Archive copy incomplete');
  }
  // Re-check under lock: a deletion that started while copying wins.
  const kept=await this.db.transaction(async c=>{
   await c.query('SELECT id FROM users WHERE id=$1 FOR UPDATE',[userId]);
   const row=(await c.query("SELECT id FROM archive_copies WHERE asset_id=$1 AND lease_id=$2 AND state='COPYING' FOR UPDATE",[assetId,lease])).rows[0];if(!row)return false;
   const still=(await c.query(`SELECT a.id FROM assets a WHERE a.id=$1 AND a.user_id=$2 AND a.storage_version_id=$3 AND a.expected_checksum=$4 AND ${this.eligible('a')}`,[assetId,userId,asset.storage_version_id,asset.expected_checksum])).rowCount;
   if(!still)return false;
   await c.query("UPDATE archive_copies SET state='VERIFIED',verified_at=now(),size_bytes=$2,sha256=$3,last_error_code=NULL,lease_id=NULL,lease_until=NULL,updated_at=now() WHERE id=$1",[row.id,size,asset.expected_checksum]);
   await this.audit(c,'ARCHIVE_COPY',assetId,correlation,'VERIFIED');return true;
  });
  if(kept)return{state:'VERIFIED' as const};
  // Not kept: remove what was written so nothing outlives the decision.
  await this.archive.delete(key);
  await this.db.transaction(async c=>{const r=await c.query("UPDATE archive_copies SET state='DELETED',deleted_at=now(),lease_id=NULL,lease_until=NULL,updated_at=now() WHERE asset_id=$1 AND lease_id=$2 AND state='COPYING' RETURNING id",[assetId,lease]);if(r.rowCount)await this.audit(c,'ARCHIVE_COPY_DISCARDED',assetId,correlation,'DELETED');});
  return{state:'DISCARDED' as const};
 }
 // Account deletion: removes every archive copy for the user. Returns how many
 // copies are still outstanding; the caller must not finish while any remain.
 // A copy still in flight is marked DELETED now (its job then discards what it
 // wrote) and its key is deleted again by the sweep once that job's lease ends.
 async purgeUser(userId:string,correlation:string=randomUUID(),limit=200){
  const rows=(await this.db.query("SELECT id,asset_id,provider,binding,object_key FROM archive_copies WHERE user_id=$1 AND state<>'DELETED' ORDER BY id LIMIT $2",[userId,limit])).rows;
  let deleted=0;
  for(const r of rows){
   this.archive.assertBinding(r.provider,r.binding);
   await this.audit(this.db,'ARCHIVE_COPY_DELETE',r.asset_id,correlation,'REQUESTED');
   await this.archive.delete(r.object_key);
   await this.db.transaction(async c=>{const u=await c.query("UPDATE archive_copies SET state='DELETED',deleted_at=now(),last_error_code=CASE WHEN state='COPYING' AND lease_until>now() THEN 'RECHECK_AFTER_COPY' ELSE NULL END,lease_id=NULL,updated_at=now() WHERE id=$1 AND state<>'DELETED' RETURNING id",[r.id]);if(u.rowCount){deleted++;await this.audit(c,'ARCHIVE_COPY_DELETE',r.asset_id,correlation,'DELETED');}});
  }
  const remaining=Number((await this.db.query("SELECT count(*)::int n FROM archive_copies WHERE user_id=$1 AND state<>'DELETED'",[userId])).rows[0]!.n);
  return{deleted,remaining};
 }
 // Second delete for keys whose copy was still running when the account was deleted.
 async recheckDeleted(limit=100){if(!this.available())return{rechecked:0};
  const rows=(await this.db.query("SELECT id,asset_id,provider,binding,object_key FROM archive_copies WHERE state='DELETED' AND last_error_code='RECHECK_AFTER_COPY' AND (lease_until IS NULL OR lease_until<=now()) ORDER BY id LIMIT $1",[limit])).rows;
  for(const r of rows){this.archive.assertBinding(r.provider,r.binding);await this.archive.delete(r.object_key);await this.db.transaction(async c=>{if((await c.query("UPDATE archive_copies SET last_error_code=NULL,lease_until=NULL,updated_at=now() WHERE id=$1 AND last_error_code='RECHECK_AFTER_COPY' RETURNING id",[r.id])).rowCount)await this.audit(c,'ARCHIVE_COPY_DELETE',r.asset_id,r.id,'RECHECKED');});}
  return{rechecked:rows.length};}
 // Admin/metrics view: counts only, never keys or ids.
 async summary(){return(await this.db.query("SELECT state,count(*)::int AS count,COALESCE(sum(size_bytes),0)::text AS bytes FROM archive_copies GROUP BY state ORDER BY state")).rows;}
}
