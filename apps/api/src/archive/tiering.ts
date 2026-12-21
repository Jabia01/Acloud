import {Inject,Injectable,Logger,Optional} from '@nestjs/common';
import {randomUUID} from 'node:crypto';
import type {PoolClient} from 'pg';
import {DatabaseService} from '../database.service';
import {ObjectStorageProvider} from '../uploads/storage';
import {DurableJobs,type DurableJob} from '../hardening/jobs';
import {ObservabilityService} from '../hardening/observability';
import {ArchiveStore} from './store';
import {DurableEmailQueue} from '../hardening/email';
type Q={query(sql:string,values?:unknown[]):Promise<{rows:any[];rowCount:number|null}>};
export const TIER_MAX_ATTEMPTS=12;
export const COLD_STORAGE_NOTICE='cold-storage-2026-12';
// Never shorter than the approved 7 days, whatever the environment says.
export function hotRemovalDays(env:NodeJS.ProcessEnv=process.env){const raw=env.ARCHIVE_HOT_REMOVAL_DAYS??'7';if(!/^\d{1,3}$/.test(raw))throw new Error('Invalid archive configuration');const n=Number(raw);if(n<7||n>365)throw new Error('Invalid archive configuration');return n;}
export function archivePlansEnabled(env:NodeJS.ProcessEnv=process.env){return env.ARCHIVE_PLANS_ENABLED==='true';}
const PLAN=`(SELECT p.storage_tier FROM entitlements e JOIN billing_plans p ON p.id=e.plan_id JOIN subscriptions s ON s.user_id=e.user_id AND s.plan_id=e.plan_id WHERE e.user_id=a.user_id AND e.source='SUBSCRIPTION' AND s.status='ACTIVE')`;
const ACTIVE_ACCOUNT=`EXISTS(SELECT 1 FROM users u WHERE u.id=a.user_id AND u.status='ACTIVE' AND u.privacy_state='ACTIVE') AND NOT EXISTS(SELECT 1 FROM deletion_requests r WHERE r.user_id=a.user_id AND r.state IN('COOLDOWN','IN_PROGRESS','FAILED_REVIEW','DELETED')) AND NOT EXISTS(SELECT 1 FROM account_deletion_tombstones t WHERE t.user_id=a.user_id) AND NOT EXISTS(SELECT 1 FROM data_holds h WHERE h.user_id=a.user_id AND h.released_at IS NULL)`;
export const FREE_ARCHIVE_DAYS=90,FREE_NOTICE_DAYS=14;
// Free account: no paid or recovering subscription and no staff-granted storage.
const FREE=`EXISTS(SELECT 1 FROM entitlements e JOIN billing_plans p ON p.id=e.plan_id WHERE e.user_id=a.user_id AND e.source='FREE' AND p.code='FREE_5') AND NOT EXISTS(SELECT 1 FROM subscriptions s WHERE s.user_id=a.user_id AND s.status IN('ACTIVE','PAST_DUE','GRACE_PERIOD','CANCEL_AT_PERIOD_END')) AND NOT EXISTS(SELECT 1 FROM manual_entitlements m WHERE m.user_id=a.user_id AND (m.expires_at IS NULL OR m.expires_at>now()))`;
const FREE_OPEN=`EXISTS(SELECT 1 FROM beta_switches b WHERE b.name='archive_free_tiering' AND b.blocked=false)`;
// A hot original may be removed only when every one of these holds (ACL-007, AGENTS.md):
// archive plan paid and active, consent recorded, verified archive copy of the exact
// protected bytes for at least the waiting period, account active with no deletion or hold.
const REMOVABLE=(days:number)=>`a.status='PROTECTED' AND a.privacy_deleted_at IS NULL AND a.storage_tier='HOT' AND a.original_removed_at IS NULL AND a.storage_version_id IS NOT NULL AND a.storage_version_id<>'null'
 AND x.state='VERIFIED' AND x.hot_removed_at IS NULL AND x.verified_at<=now()-interval '${days} days' AND x.size_bytes=a.verified_size_bytes AND x.sha256=a.expected_checksum AND x.source_version_id=a.storage_version_id
 AND ${ACTIVE_ACCOUNT} AND (
  (${PLAN}='ARCHIVE' AND EXISTS(SELECT 1 FROM archive_tier_consents k WHERE k.user_id=a.user_id))
  -- Step 3b: free files older than 90 days, only after the notice's 14 days have passed.
  OR (${FREE_OPEN} AND ${FREE} AND a.protected_at<=now()-interval '${FREE_ARCHIVE_DAYS} days' AND EXISTS(SELECT 1 FROM free_archive_notices n WHERE n.user_id=a.user_id AND n.moves_from<=now())))`;
// Back on a paid Regular plan: originals come back to B2 at Acloud's cost, newest first.
const REHYDRATABLE=`a.status='PROTECTED' AND a.privacy_deleted_at IS NULL AND a.original_purged_at IS NOT NULL AND a.storage_tier IN('ARCHIVED','RESTORING') AND x.state='VERIFIED' AND ${PLAN}='REGULAR' AND ${ACTIVE_ACCOUNT}`;
// ACL-007 step 3: hot-copy removal for archive plans and rehydration for Regular plans.
@Injectable() export class ArchiveTieringService{
 private readonly logger=new Logger(ArchiveTieringService.name);
 constructor(@Inject(DatabaseService)private db:DatabaseService,@Inject(ObjectStorageProvider)private storage:ObjectStorageProvider,@Inject(ArchiveStore)private archive:ArchiveStore,@Inject(DurableJobs)private jobs:DurableJobs,@Optional()@Inject(ObservabilityService)private obs?:ObservabilityService,@Optional()@Inject(DurableEmailQueue)private mail?:DurableEmailQueue){}
 // Strict switch: the row must exist and be open, in every environment.
 async open(c?:Q){const q:Q=c??this.db;const r=(await q.query("SELECT blocked FROM beta_switches WHERE name='archive_tiering'")).rows[0];return!!r&&r.blocked===false&&!!this.archive.identity();}
 private async audit(c:Q,action:string,assetId:string,correlation:string,outcome:string){await c.query("INSERT INTO security_audit(id,actor_type,action,target_type,target_id,correlation_id,outcome) VALUES($1,'WORKER',$2,'asset',$3,$4,$5)",[randomUUID(),action,assetId,correlation,outcome]);}
 async sweep(limit=200){if(!await this.open())return{removals:0,purges:0,rehydrations:0,notices:0};const days=hotRemovalDays(),n=Math.min(Math.max(limit,1),1000),slot=Math.floor(Date.now()/3600000);
  // Left a Regular plan mid-way: the file simply stays in the archive.
  await this.db.query(`UPDATE assets a SET storage_tier='ARCHIVED',tier_attempts=0,updated_at=now() WHERE a.storage_tier='RESTORING' AND a.hot_version_id IS NULL AND ${PLAN} IS DISTINCT FROM 'REGULAR'`);
  const notices=await this.notifyFree(n);
  const removals=(await this.db.query(`SELECT a.id,a.user_id FROM assets a JOIN archive_copies x ON x.asset_id=a.id AND x.user_id=a.user_id WHERE ${REMOVABLE(days)} ORDER BY x.verified_at,a.id LIMIT $1`,[n])).rows;
  for(const r of removals)await this.jobs.enqueue('ARCHIVE_HOT_REMOVAL',r.id+':'+slot,{userId:r.user_id,assetId:r.id});
  const purges=(await this.db.query("SELECT a.id,a.user_id FROM assets a WHERE a.original_removed_at IS NOT NULL AND a.original_purged_at IS NULL AND a.tier_attempts<$2 ORDER BY a.original_removed_at LIMIT $1",[n,TIER_MAX_ATTEMPTS])).rows;
  for(const r of purges)await this.jobs.enqueue('ARCHIVE_HOT_REMOVAL',r.id+':'+slot,{userId:r.user_id,assetId:r.id});
  const back=(await this.db.query(`SELECT a.id,a.user_id FROM assets a JOIN archive_copies x ON x.asset_id=a.id AND x.user_id=a.user_id WHERE ${REHYDRATABLE} AND a.tier_attempts<$2 ORDER BY a.protected_at DESC,a.id LIMIT $1`,[n,TIER_MAX_ATTEMPTS])).rows;
  for(const r of back)await this.jobs.enqueue('ARCHIVE_REHYDRATE',r.id+':'+slot,{userId:r.user_id,assetId:r.id});
  return{removals:removals.length,purges:purges.length,rehydrations:back.length,notices};}
 // Step 3b: tells a free account 14 days ahead that files older than 90 days will move
 // to cold storage. Sent once, through the durable email queue.
 async notifyFree(limit=200){if(!(await this.db.query(`SELECT 1 FROM beta_switches b WHERE b.name='archive_free_tiering' AND b.blocked=false`)).rowCount)return 0;
  const users=(await this.db.query(`SELECT DISTINCT a.user_id FROM assets a JOIN archive_copies x ON x.asset_id=a.id AND x.user_id=a.user_id WHERE a.status='PROTECTED' AND a.privacy_deleted_at IS NULL AND a.storage_tier='HOT' AND x.state='VERIFIED' AND a.protected_at<=now()-interval '${FREE_ARCHIVE_DAYS-FREE_NOTICE_DAYS} days' AND ${FREE} AND ${ACTIVE_ACCOUNT} AND NOT EXISTS(SELECT 1 FROM free_archive_notices n WHERE n.user_id=a.user_id) LIMIT $1`,[limit])).rows;
  let sent=0;for(const{user_id}of users){await this.db.transaction(async c=>{const u=(await c.query("SELECT email FROM users WHERE id=$1 AND status='ACTIVE' AND privacy_state='ACTIVE' FOR UPDATE",[user_id])).rows[0];if(!u||(await c.query('SELECT 1 FROM free_archive_notices WHERE user_id=$1',[user_id])).rowCount)return;
   const moves=new Date(Date.now()+(FREE_NOTICE_DAYS+1)*86400000),date=moves.toISOString().slice(0,10);   if(!this.mail?.enqueueInTransaction)throw new Error('Email queue unavailable');await this.mail.enqueueInTransaction({to:u.email,kind:'storage',token:date},c,user_id);
   const email=(await c.query("SELECT id FROM durable_email WHERE user_id=$1 AND kind='storage' AND created_at=now() LIMIT 1",[user_id])).rows[0];
   await c.query("INSERT INTO free_archive_notices(user_id,email_id,moves_from) VALUES($1,$2,$3::date)",[user_id,email?.id??null,date]);
   await c.query("INSERT INTO security_audit(id,actor_type,action,target_type,target_id,correlation_id,outcome) VALUES($1,'WORKER','FREE_ARCHIVE_NOTICE','user',$2,$3,'SENT')",[randomUUID(),user_id,randomUUID()]);sent++;});}
  return sent;}
 // Removes the B2 original of one file of an archive-plan account. The decision is
 // recorded and audited first; then the exact verified version is deleted and the
 // removal confirmed against the bucket.
 async removeHot(userId:string,assetId:string,job?:Pick<DurableJob,'id'>){
  if(!await this.open())return{state:'PAUSED' as const};
  const correlation=job?.id??randomUUID(),days=hotRemovalDays();
  const pending=(await this.db.query('SELECT original_removed_at,original_purged_at FROM assets WHERE id=$1 AND user_id=$2',[assetId,userId])).rows[0];
  if(!pending)return{state:'SKIPPED' as const};
  if(!pending.original_removed_at){
   // The archive must still report the copy before anything is decided.
   const copy=(await this.db.query("SELECT x.object_key,x.provider,x.binding,x.size_bytes FROM archive_copies x WHERE x.asset_id=$1 AND x.user_id=$2 AND x.state='VERIFIED'",[assetId,userId])).rows[0];if(!copy)return{state:'SKIPPED' as const};
   try{this.archive.assertBinding(copy.provider,copy.binding);const head=await this.archive.head(copy.object_key);if(!head||head.sizeBytes!==Number(copy.size_bytes)){await this.obs?.emit('ARCHIVE_INTEGRITY_ISSUE','CRITICAL',{count:1}).catch(()=>{});return{state:'SKIPPED' as const};}}
   catch{throw new Error('Archive unavailable');}
   const decided=await this.db.transaction(async c=>{
    await c.query('SELECT id FROM users WHERE id=$1 FOR UPDATE',[userId]);
    const a=(await c.query(`SELECT a.id FROM assets a JOIN archive_copies x ON x.asset_id=a.id AND x.user_id=a.user_id WHERE a.id=$1 AND a.user_id=$2 AND ${REMOVABLE(days)} FOR UPDATE OF a,x`,[assetId,userId])).rows[0];
    if(!a||!await this.open(c))return false;
    await c.query("UPDATE assets SET storage_tier='ARCHIVED',original_removed_at=now(),tier_attempts=0,updated_at=now() WHERE id=$1",[assetId]);
    await c.query("UPDATE archive_copies SET hot_removed_at=now(),updated_at=now() WHERE asset_id=$1",[assetId]);
    await this.audit(c,'ARCHIVE_HOT_REMOVAL',assetId,correlation,'REQUESTED');return true;
   });
   if(!decided)return{state:'SKIPPED' as const};
  }else if(pending.original_purged_at)return{state:'SKIPPED' as const};
  return this.purge(userId,assetId,correlation);
 }
 private async purge(userId:string,assetId:string,correlation:string){
  const a=(await this.db.query('SELECT * FROM assets WHERE id=$1 AND user_id=$2 AND original_removed_at IS NOT NULL AND original_purged_at IS NULL',[assetId,userId])).rows[0];if(!a)return{state:'SKIPPED' as const};
  try{
   this.storage.assertBinding(a.storage_provider,a.storage_binding);
   if((await this.storage.versionsForDeletion(a.storage_object_key)).includes(a.storage_version_id))await this.storage.deleteObject(a.storage_object_key,a.storage_version_id);
   if((await this.storage.versionsForDeletion(a.storage_object_key)).includes(a.storage_version_id))throw new Error('Removal not confirmed');
  }catch{await this.db.query('UPDATE assets SET tier_attempts=tier_attempts+1,updated_at=now() WHERE id=$1',[assetId]);this.logger.warn({code:'ARCHIVE_HOT_REMOVAL_PENDING'});throw new Error('Hot removal incomplete');}
  await this.db.transaction(async c=>{const r=await c.query('UPDATE assets SET original_purged_at=now(),tier_attempts=0,updated_at=now() WHERE id=$1 AND original_purged_at IS NULL RETURNING id',[assetId]);if(r.rowCount)await this.audit(c,'ARCHIVE_HOT_REMOVAL',assetId,correlation,'REMOVED');});
  return{state:'REMOVED' as const};
 }
 // Writes an archived original back to B2 for an account on a Regular plan. The bytes
 // are hashed on the way in and the new version is read back and verified before use.
 async rehydrate(userId:string,assetId:string,job?:Pick<DurableJob,'id'>){
  if(!await this.open())return{state:'PAUSED' as const};
  const correlation=job?.id??randomUUID();
  const claim=await this.db.transaction(async c=>{
   await c.query('SELECT id FROM users WHERE id=$1 FOR SHARE',[userId]);
   const a=(await c.query(`SELECT a.*,x.object_key,x.provider,x.binding,x.size_bytes AS archive_size,x.sha256 AS archive_sha FROM assets a JOIN archive_copies x ON x.asset_id=a.id AND x.user_id=a.user_id WHERE a.id=$1 AND a.user_id=$2 AND ${REHYDRATABLE} FOR UPDATE OF a`,[assetId,userId])).rows[0];
   if(!a||a.tier_attempts>=TIER_MAX_ATTEMPTS)return null;
   if(a.archive_sha!==a.expected_checksum||Number(a.archive_size)!==Number(a.verified_size_bytes))return null;
   await c.query("UPDATE assets SET tier_attempts=tier_attempts+1,updated_at=now() WHERE id=$1",[assetId]);
   if(a.storage_tier==='ARCHIVED'){await c.query("UPDATE assets SET storage_tier='RESTORING' WHERE id=$1",[assetId]);await this.audit(c,'ARCHIVE_REHYDRATE',assetId,correlation,'REQUESTED');}
   return a;
  });
  if(!claim)return{state:'SKIPPED' as const};
  const size=Number(claim.verified_size_bytes);
  try{
   this.archive.assertBinding(claim.provider,claim.binding);
   if(claim.storage_tier==='ARCHIVED')await this.archive.requestRestore(claim.object_key);
   const ready=await this.archive.restoreState(claim.object_key);
   if(ready==='MISSING'){await this.obs?.emit('ARCHIVE_INTEGRITY_ISSUE','CRITICAL',{count:1}).catch(()=>{});return{state:'FAILED' as const};}
   if(ready==='PENDING')return{state:'WAITING' as const};
  }catch{throw new Error('Rehydration request incomplete');}
  let version:string|null=null;
  try{
   this.storage.assertBinding(claim.storage_provider,claim.storage_binding);
   const src=await this.archive.read(claim.object_key);if(src.sizeBytes!==size)throw new Error('Archive size mismatch');
   version=(await this.storage.putObject(claim.storage_object_key,src.body,size,claim.expected_checksum)).versionId;
   const check=await this.storage.verifyObject(claim.storage_object_key,size,claim.expected_checksum,version);
   if(!check.ok||check.checksum!==claim.expected_checksum||check.sizeBytes!==size)throw new Error('Rehydrated verification failed');
  }catch{if(version)await this.storage.deleteObject(claim.storage_object_key,version).catch(()=>{});this.logger.warn({code:'ARCHIVE_REHYDRATE_FAILED'});throw new Error('Rehydration incomplete');}
  const kept=await this.db.transaction(async c=>{
   await c.query('SELECT id FROM users WHERE id=$1 FOR UPDATE',[userId]);
   const row=(await c.query(`SELECT a.id FROM assets a JOIN archive_copies x ON x.asset_id=a.id AND x.user_id=a.user_id WHERE a.id=$1 AND a.user_id=$2 AND a.storage_tier='RESTORING' AND ${REHYDRATABLE} FOR UPDATE OF a`,[assetId,userId])).rows[0];
   if(!row)return false;
   await c.query("UPDATE assets SET storage_tier='HOT',hot_version_id=$2,tier_attempts=0,updated_at=now() WHERE id=$1",[assetId,version]);
   await this.audit(c,'ARCHIVE_REHYDRATE',assetId,correlation,'VERIFIED');return true;
  });
  if(!kept){await this.storage.deleteObject(claim.storage_object_key,version!);return{state:'DISCARDED' as const};}
  return{state:'HOT' as const};
 }
 // Customer-visible summary for the account and pricing pages. Counts only.
 async summary(userId:string,c?:PoolClient){const q:Q=c??this.db;const r=(await q.query("SELECT count(*) FILTER(WHERE storage_tier='ARCHIVED')::int AS archived,count(*) FILTER(WHERE storage_tier='RESTORING')::int AS restoring FROM assets WHERE user_id=$1 AND status='PROTECTED' AND privacy_deleted_at IS NULL",[userId])).rows[0];return{archivedFiles:r.archived,returningFiles:r.restoring};}
}
