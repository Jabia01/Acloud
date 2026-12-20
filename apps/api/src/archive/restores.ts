import {BadRequestException,ConflictException,ForbiddenException,HttpException,HttpStatus,Inject,Injectable,Logger,NotFoundException,Optional,ServiceUnavailableException} from '@nestjs/common';
import {createHash,randomUUID} from 'node:crypto';
import type {PoolClient} from 'pg';
import {DatabaseService} from '../database.service';
import type {Principal} from '../auth/auth.service';
import {uuid} from '../auth/input';
import {ObjectStorageProvider} from '../uploads/storage';
import {downloadTTL} from '../uploads/input';
import {DurableJobs,type DurableJob} from '../hardening/jobs';
import {ObservabilityService} from '../hardening/observability';
import {ArchiveStore} from './store';
import {RestorePaymentService} from './restore-payments';
type Q={query(sql:string,values?:unknown[]):Promise<{rows:any[];rowCount:number|null}>};
export const GB=1_000_000_000;
export const RESTORE_STAGE_DAYS=7,RESTORE_MAX_ITEMS=1000,RESTORE_MAX_ATTEMPTS=8,QUOTE_MINUTES=30;
function intSetting(name:string,fallback:number,max:number){const raw=process.env[name];if(raw===undefined||raw==='')return fallback;const n=Number(raw);if(!Number.isSafeInteger(n)||n<0||n>max)throw new Error('Invalid restore configuration');return n;}
// ₦100 per GB above the free allowance (owner decision, 2026-12-20). Minor units (kobo).
export const restorePricePerGbMinor=()=>intSetting('RESTORE_PRICE_PER_GB_MINOR',10000,10_000_000);
export const restoreDailyCapBytes=()=>intSetting('RESTORE_DAILY_CAP_BYTES',200*GB,100_000*GB);
// Pure quote arithmetic: allowance first, then whole paid GB, rounded up.
export function restoreQuote(totalBytes:number,remainingAllowance:number,pricePerGb:number){const allowance=Math.max(0,Math.min(totalBytes,remainingAllowance)),paid=totalBytes-allowance,paidGb=Math.ceil(paid/GB);return{allowanceBytes:allowance,paidBytes:paid,paidGb,amountMinor:paidGb*pricePerGb};}
export function stageKey(itemId:string){return`restores/${createHash('sha256').update(itemId).digest('hex').slice(0,8)}/${itemId}`;}
const monthStart=`date_trunc('month',now() AT TIME ZONE 'UTC')::date`;
// ACL-007 step 2: restores from the archive into a private, short-lived staging copy.
@Injectable() export class ArchiveRestoreService{
 private readonly logger=new Logger(ArchiveRestoreService.name);
 constructor(@Inject(DatabaseService)private db:DatabaseService,@Inject(ObjectStorageProvider)private storage:ObjectStorageProvider,@Inject(ArchiveStore)private archive:ArchiveStore,@Inject(DurableJobs)private jobs:DurableJobs,@Optional()@Inject(ObservabilityService)private obs?:ObservabilityService,@Optional()@Inject(RestorePaymentService)private payments?:RestorePaymentService){}
 // Strict switch: the row must exist and be open, in every environment.
 private async open(c?:Q){const q:Q=c??this.db;const r=(await q.query("SELECT blocked FROM beta_switches WHERE name='archive_restores'")).rows[0];return!!r&&r.blocked===false&&!!this.archive.identity();}
 private async requireOpen(c?:Q){if(!await this.open(c))throw new ServiceUnavailableException('Restores are paused');}
 private async audit(c:Q,actor:'ACCOUNT'|'WORKER',action:string,target:string,correlation:string,outcome:string,actorId:string|null=null){await c.query("INSERT INTO security_audit(id,actor_type,actor_id,action,target_type,target_id,correlation_id,outcome) VALUES($1,$2,$3,$4,'restore',$5,$6,$7)",[randomUUID(),actor,actorId,action,target,correlation,outcome]);}
 private async activeUser(c:Q,userId:string){return!!(await c.query("SELECT id FROM users u WHERE id=$1 AND status='ACTIVE' AND privacy_state='ACTIVE' AND NOT EXISTS(SELECT 1 FROM deletion_requests r WHERE r.user_id=u.id AND r.state IN('COOLDOWN','IN_PROGRESS','FAILED_REVIEW','DELETED')) AND NOT EXISTS(SELECT 1 FROM account_deletion_tombstones t WHERE t.user_id=u.id)",[userId])).rowCount;}
 private async remainingAllowance(c:Q,userId:string){const plan=(await c.query('SELECT p.restore_allowance_bytes FROM entitlements e JOIN billing_plans p ON p.id=e.plan_id WHERE e.user_id=$1',[userId])).rows[0];const used=(await c.query(`SELECT bytes FROM restore_usage WHERE user_id=$1 AND month=${monthStart}`,[userId])).rows[0];return Math.max(0,Number(plan?.restore_allowance_bytes??0)-Number(used?.bytes??0));}
 private async dailyUsed(c:Q,userId:string){return Number((await c.query("SELECT COALESCE(sum(total_bytes),0)::text n FROM restore_requests WHERE user_id=$1 AND kind='STANDARD' AND confirmed_at>=date_trunc('day',now()) AND state IN('RESTORING','READY','EXPIRED','FAILED')",[userId])).rows[0].n);}
 // Lost-phone restore: one 7-day window every 12 months that ignores the daily cap.
 private async lostPhoneAllowed(c:Q,userId:string){const first=(await c.query("SELECT min(confirmed_at) AS at FROM restore_requests WHERE user_id=$1 AND kind='LOST_PHONE' AND confirmed_at>now()-interval '365 days'",[userId])).rows[0]?.at;return!first||new Date(first).getTime()>Date.now()-RESTORE_STAGE_DAYS*86400000;}
 private parse(body:unknown){const b=body as {assetIds?:unknown;kind?:unknown};if(!b||typeof b!=='object'||!Array.isArray(b.assetIds)||!b.assetIds.length||b.assetIds.length>RESTORE_MAX_ITEMS)throw new BadRequestException('Choose between 1 and 1000 items');const kind=b.kind===undefined?'STANDARD':b.kind;if(kind!=='STANDARD'&&kind!=='LOST_PHONE')throw new BadRequestException('Invalid restore kind');return{assetIds:[...new Set(b.assetIds.map(uuid))],kind:kind as 'STANDARD'|'LOST_PHONE'};}
 private projection(r:any,items?:any[]){return{id:r.id,kind:r.kind,state:r.state,itemCount:r.item_count,totalBytes:Number(r.total_bytes),allowanceBytes:Number(r.allowance_bytes),paidBytes:Number(r.paid_bytes),amountMinor:Number(r.amount_minor),currency:r.currency,quoteExpiresAt:r.quote_expires_at,readyAt:r.ready_at,expiresAt:r.expires_at,readyWithinHours:48,...(items?{items:items.map(i=>({assetId:i.asset_id,state:i.state,sizeBytes:Number(i.size_bytes)}))}:{})};}
 // Quote: what the restore costs. Nothing is reserved or charged until confirmed.
 async quote(p:Principal,body:unknown){const{assetIds,kind}=this.parse(body);await this.requireOpen();
  return this.db.transaction(async c=>{
   await c.query('SELECT id FROM users WHERE id=$1 FOR UPDATE',[p.userId]);if(!await this.activeUser(c,p.userId))throw new ForbiddenException('Account unavailable');
   const id=this.archive.identity()!;
   const rows=(await c.query("SELECT a.id,x.id AS copy_id,x.size_bytes,x.sha256 FROM assets a JOIN archive_copies x ON x.asset_id=a.id AND x.user_id=a.user_id WHERE a.user_id=$1 AND a.id=ANY($2::uuid[]) AND a.status='PROTECTED' AND a.privacy_deleted_at IS NULL AND x.state='VERIFIED' AND x.provider=$3 AND x.binding=$4 AND x.sha256=a.expected_checksum",[p.userId,assetIds,id.provider,id.binding])).rows;
   if(rows.length!==assetIds.length)throw new ConflictException('Some items are not in the archive');
   if(kind==='LOST_PHONE'&&!await this.lostPhoneAllowed(c,p.userId))throw new ConflictException('Lost-phone restore already used this year');
   const total=rows.reduce((n,r)=>n+Number(r.size_bytes),0);
   if(kind==='STANDARD'&&await this.dailyUsed(c,p.userId)+total>restoreDailyCapBytes())throw new ConflictException('Daily restore limit reached');
   const price=restorePricePerGbMinor(),q=restoreQuote(total,await this.remainingAllowance(c,p.userId),price),reqId=randomUUID();
   const r=(await c.query(`INSERT INTO restore_requests(id,user_id,kind,item_count,total_bytes,allowance_bytes,paid_bytes,amount_minor,price_per_gb_minor,quote_expires_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,now()+interval '${QUOTE_MINUTES} minutes') RETURNING *`,[reqId,p.userId,kind,rows.length,total,q.allowanceBytes,q.paidBytes,q.amountMinor,price])).rows[0];
   for(const a of rows)await c.query('INSERT INTO restore_request_items(id,request_id,user_id,asset_id,archive_copy_id,size_bytes,sha256) VALUES($1,$2,$3,$4,$5,$6,$7)',[randomUUID(),reqId,p.userId,a.id,a.copy_id,a.size_bytes,a.sha256]);
   await this.audit(c,'ACCOUNT','RESTORE_QUOTED',reqId,reqId,'RECORDED',p.userId);
   return this.projection(r);
  });}
 // Confirm: re-prices under lock. A free restore starts at once; a paid one waits for
 // server-verified payment (POST /restores/:id/checkout) and starts nothing here.
 async confirm(p:Principal,requestId:string){await this.requireOpen();
  const result=await this.db.transaction(async c=>{
   await c.query('SELECT id FROM users WHERE id=$1 FOR UPDATE',[p.userId]);if(!await this.activeUser(c,p.userId))throw new ForbiddenException('Account unavailable');
   const r=(await c.query('SELECT * FROM restore_requests WHERE id=$1 AND user_id=$2 FOR UPDATE',[requestId,p.userId])).rows[0];if(!r)throw new NotFoundException();
   if(r.state==='RESTORING'||r.state==='READY')return{request:r,started:false};
   if(r.state!=='QUOTED')throw new ConflictException('Quote no longer valid');
   if(new Date(r.quote_expires_at).getTime()<=Date.now())throw new ConflictException('Quote expired');
   if(r.kind==='LOST_PHONE'&&!await this.lostPhoneAllowed(c,p.userId))throw new ConflictException('Lost-phone restore already used this year');
   if(r.kind==='STANDARD'&&await this.dailyUsed(c,p.userId)+Number(r.total_bytes)>restoreDailyCapBytes())throw new ConflictException('Daily restore limit reached');
   const q=restoreQuote(Number(r.total_bytes),await this.remainingAllowance(c,p.userId),Number(r.price_per_gb_minor));
   if(q.amountMinor>0){const u=(await c.query("UPDATE restore_requests SET state='PAYMENT_REQUIRED',allowance_bytes=$2,paid_bytes=$3,amount_minor=$4,updated_at=now() WHERE id=$1 RETURNING *",[r.id,q.allowanceBytes,q.paidBytes,q.amountMinor])).rows[0];await this.audit(c,'ACCOUNT','RESTORE_PAYMENT_REQUIRED',r.id,r.id,'RECORDED',p.userId);return{request:u,started:false,payment:true};}
   if(q.allowanceBytes)await c.query(`INSERT INTO restore_usage(user_id,month,bytes) VALUES($1,${monthStart},$2) ON CONFLICT(user_id,month) DO UPDATE SET bytes=restore_usage.bytes+EXCLUDED.bytes`,[p.userId,q.allowanceBytes]);
   const u=(await c.query("UPDATE restore_requests SET state='RESTORING',allowance_bytes=$2,paid_bytes=0,amount_minor=0,confirmed_at=now(),updated_at=now() WHERE id=$1 RETURNING *",[r.id,q.allowanceBytes])).rows[0];
   const items=(await c.query('SELECT asset_id FROM restore_request_items WHERE request_id=$1',[r.id])).rows;
   for(const i of items)await this.jobs.enqueue('ARCHIVE_RESTORE',r.id+':'+i.asset_id+':0',{userId:p.userId,requestId:r.id,assetId:i.asset_id},c);
   await this.audit(c,'ACCOUNT','RESTORE_STARTED',r.id,r.id,'REQUESTED',p.userId);
   return{request:u,started:true};
  });
  if((result as any).payment)throw new HttpException({statusCode:402,message:'Payment required',restore:this.projection(result.request)},HttpStatus.PAYMENT_REQUIRED);
  return this.projection(result.request);}
 // Paid restores: checkout on the web, then the server verifies the payment before anything starts.
 async checkout(p:Principal,requestId:string){await this.requireOpen();if(!this.payments)throw new ServiceUnavailableException('Billing unavailable');return this.payments.checkout(p,requestId);}
 async verifyPayment(p:Principal,requestId:string){if(!this.payments)throw new ServiceUnavailableException('Billing unavailable');await this.payments.verify(p,requestId);return this.status(p,requestId);}
 async status(p:Principal,requestId:string){const r=(await this.db.query('SELECT * FROM restore_requests WHERE id=$1 AND user_id=$2',[requestId,p.userId])).rows[0];if(!r)throw new NotFoundException();const items=(await this.db.query('SELECT asset_id,state,size_bytes FROM restore_request_items WHERE request_id=$1 AND user_id=$2 ORDER BY asset_id',[requestId,p.userId])).rows;return this.projection(r,items);}
 // Files the person can restore: protected items with a verified archive copy. Ids, sizes and dates only.
 async archived(p:Principal,cursor?:string){if(cursor!==undefined)uuid(cursor);const rows=(await this.db.query("SELECT a.id,a.media_type,a.protected_at,x.size_bytes FROM assets a JOIN archive_copies x ON x.asset_id=a.id AND x.user_id=a.user_id WHERE a.user_id=$1 AND a.status='PROTECTED' AND a.privacy_deleted_at IS NULL AND x.state='VERIFIED' AND ($2::uuid IS NULL OR a.id>$2) ORDER BY a.id LIMIT 101",[p.userId,cursor??null])).rows;const page=rows.slice(0,100);return{items:page.map(r=>({assetId:r.id,mediaType:r.media_type,protectedAt:r.protected_at,sizeBytes:Number(r.size_bytes)})),nextCursor:rows.length>100?page.at(-1)!.id:null,restoresOpen:await this.open()};}
 async list(p:Principal){return(await this.db.query('SELECT * FROM restore_requests WHERE user_id=$1 ORDER BY created_at DESC LIMIT 50',[p.userId])).rows.map(r=>this.projection(r));}
 // Short-lived link to the staged copy only. Never the archive, never a permanent URL.
 async authorize(p:Principal,requestId:string,assetId:string){if(!p.deviceId)throw new ForbiddenException('Device session required');await this.requireOpen();
  const i=(await this.db.query("SELECT i.stage_key,i.stage_version_id,i.stage_binding,i.size_bytes FROM restore_request_items i JOIN restore_requests r ON r.id=i.request_id AND r.user_id=i.user_id JOIN users u ON u.id=i.user_id WHERE i.request_id=$1 AND i.user_id=$2 AND i.asset_id=$3 AND i.state='READY' AND r.state='READY' AND r.expires_at>now() AND u.status='ACTIVE' AND u.privacy_state='ACTIVE'",[requestId,p.userId,assetId])).rows[0];
  if(!i)throw new NotFoundException();this.assertStage(i.stage_binding);
  const authorization=await this.storage.createDownloadAuthorization(i.stage_key,i.stage_version_id,downloadTTL());
  await this.audit(this.db,'ACCOUNT','RESTORE_DOWNLOAD_AUTHORIZED',requestId,requestId,'RECORDED',p.userId);
  return{...authorization,assetId,sizeBytes:Number(i.size_bytes)};}
 private assertStage(binding:string|null){const current=this.storage.identity().binding;if((binding??null)!==(current??null))throw new Error('Staging binding mismatch');}
 // Worker: asks the provider for the file, then stages and re-verifies it.
 async restoreItem(userId:string,requestId:string,assetId:string,job?:Pick<DurableJob,'id'>){
  if(!await this.open())return{state:'PAUSED' as const};
  const lease=randomUUID(),correlation=job?.id??lease;
  const claim=await this.db.transaction(async c=>{
   await c.query('SELECT id FROM users WHERE id=$1 FOR SHARE',[userId]);
   const i=(await c.query("SELECT i.*,x.object_key,x.provider,x.binding,x.state AS copy_state FROM restore_request_items i JOIN restore_requests r ON r.id=i.request_id AND r.user_id=i.user_id JOIN archive_copies x ON x.id=i.archive_copy_id WHERE i.request_id=$1 AND i.user_id=$2 AND i.asset_id=$3 AND r.state='RESTORING' AND i.state IN('PENDING','REQUESTED') AND (i.lease_until IS NULL OR i.lease_until<=now()) FOR UPDATE OF i",[requestId,userId,assetId])).rows[0];
   if(!i)return null;
   if(!await this.activeUser(c,userId)||i.copy_state!=='VERIFIED'){await c.query("UPDATE restore_request_items SET state='FAILED',last_error_code='UNAVAILABLE',updated_at=now() WHERE id=$1",[i.id]);return null;}
   if(i.attempts>=RESTORE_MAX_ATTEMPTS){await c.query("UPDATE restore_request_items SET state='FAILED',last_error_code='ATTEMPTS_EXHAUSTED',updated_at=now() WHERE id=$1",[i.id]);await this.audit(c,'WORKER','RESTORE_ITEM',requestId,correlation,'FAILED');return{failed:true} as const;}
   await c.query("UPDATE restore_request_items SET attempts=attempts+1,lease_id=$2,lease_until=now()+interval '6 hours',updated_at=now() WHERE id=$1",[i.id,lease]);
   return{item:i};
  });
  if(!claim){await this.finalize(requestId);return{state:'SKIPPED' as const};}
  if('failed' in claim){await this.obs?.emit('RESTORE_FAILED','WARNING',{count:1}).catch(()=>{});await this.finalize(requestId);return{state:'FAILED' as const};}
  const i=claim.item,release=(code:string|null)=>this.db.query('UPDATE restore_request_items SET lease_id=NULL,lease_until=NULL,last_error_code=$3,updated_at=now() WHERE id=$1 AND lease_id=$2',[i.id,lease,code]);
  try{
   this.archive.assertBinding(i.provider,i.binding);
   if(i.state==='PENDING'){await this.archive.requestRestore(i.object_key);await this.db.query("UPDATE restore_request_items SET state='REQUESTED',provider_requested_at=now(),updated_at=now() WHERE id=$1 AND lease_id=$2",[i.id,lease]);}
   const ready=await this.archive.restoreState(i.object_key);
   if(ready==='MISSING'){await this.db.query("UPDATE restore_request_items SET state='FAILED',last_error_code='ARCHIVE_MISSING',lease_id=NULL,lease_until=NULL,updated_at=now() WHERE id=$1 AND lease_id=$2",[i.id,lease]);await this.obs?.emit('ARCHIVE_INTEGRITY_ISSUE','CRITICAL',{count:1}).catch(()=>{});await this.finalize(requestId);return{state:'FAILED' as const};}
   if(ready==='PENDING'){await release(null);return{state:'WAITING' as const};}
  }catch(e){await release('ARCHIVE_UNAVAILABLE');throw new Error('Restore request incomplete');}
  // Stage: bytes are hashed on the way in, then the staged version is read back and hashed again.
  const key=stageKey(i.id),size=Number(i.size_bytes);let version:string|null=null;
  try{
   const src=await this.archive.read(i.object_key);if(src.sizeBytes!==size)throw new Error('Archive size mismatch');
   version=(await this.storage.putObject(key,src.body,size,i.sha256)).versionId;
   const check=await this.storage.verifyObject(key,size,i.sha256,version);
   if(!check.ok||check.checksum!==i.sha256||check.sizeBytes!==size)throw new Error('Staged verification failed');
  }catch(e){if(version)await this.storage.deleteObject(key,version).catch(()=>{});await release('STAGING_FAILED');this.logger.warn({code:'RESTORE_STAGING_FAILED'});throw new Error('Restore staging incomplete');}
  const kept=await this.db.transaction(async c=>{
   await c.query('SELECT id FROM users WHERE id=$1 FOR UPDATE',[userId]);
   const row=(await c.query("SELECT i.id FROM restore_request_items i JOIN restore_requests r ON r.id=i.request_id WHERE i.id=$1 AND i.lease_id=$2 AND i.state='REQUESTED' AND r.state='RESTORING' FOR UPDATE OF i",[i.id,lease])).rows[0];
   if(!row||!await this.activeUser(c,userId))return false;
   await c.query("UPDATE restore_request_items SET state='READY',stage_key=$2,stage_version_id=$3,stage_binding=$4,ready_at=now(),lease_id=NULL,lease_until=NULL,last_error_code=NULL,updated_at=now() WHERE id=$1",[i.id,key,version,this.storage.identity().binding]);
   await this.audit(c,'WORKER','RESTORE_ITEM',requestId,correlation,'STAGED');return true;
  });
  if(!kept){await this.storage.deleteObject(key,version!);await this.db.query("UPDATE restore_request_items SET state='CLEANED',cleaned_at=now(),lease_id=NULL,lease_until=NULL,updated_at=now() WHERE id=$1 AND state IN('PENDING','REQUESTED')",[i.id]);return{state:'DISCARDED' as const};}
  await this.finalize(requestId);return{state:'READY' as const};
 }
 // A request is READY once nothing is still in flight and at least one item is staged.
 async finalize(requestId:string){await this.db.transaction(async c=>{const r=(await c.query("SELECT id FROM restore_requests WHERE id=$1 AND state='RESTORING' FOR UPDATE",[requestId])).rows[0];if(!r)return;const s=(await c.query("SELECT count(*) FILTER(WHERE state IN('PENDING','REQUESTED'))::int open,count(*) FILTER(WHERE state='READY')::int ready FROM restore_request_items WHERE request_id=$1",[requestId])).rows[0];if(s.open)return;
  if(s.ready)await c.query(`UPDATE restore_requests SET state='READY',ready_at=now(),expires_at=now()+interval '${RESTORE_STAGE_DAYS} days',updated_at=now() WHERE id=$1`,[requestId]);else await c.query("UPDATE restore_requests SET state='FAILED',updated_at=now() WHERE id=$1",[requestId]);});}
 // Schedule: re-polls provider restores, then removes staged copies past 7 days.
 async sweep(limit=200){
  await this.payments?.reconcile().catch(()=>{this.logger.warn({code:'RESTORE_PAYMENT_RECONCILE_FAILED'});});
  if(await this.open()){const rows=(await this.db.query("SELECT i.user_id,i.request_id,i.asset_id FROM restore_request_items i JOIN restore_requests r ON r.id=i.request_id WHERE r.state='RESTORING' AND i.state IN('PENDING','REQUESTED') AND (i.lease_until IS NULL OR i.lease_until<=now()) ORDER BY i.updated_at LIMIT $1",[limit])).rows;const slot=Math.floor(Date.now()/900000);for(const r of rows)await this.jobs.enqueue('ARCHIVE_RESTORE',r.request_id+':'+r.asset_id+':'+slot,{userId:r.user_id,requestId:r.request_id,assetId:r.asset_id});}
  await this.db.query("UPDATE restore_requests SET state='CANCELLED',updated_at=now() WHERE state='QUOTED' AND quote_expires_at<now()-interval '1 day'");
  const expired=(await this.db.query("SELECT i.id,i.request_id,i.stage_key,i.stage_version_id,i.stage_binding FROM restore_request_items i JOIN restore_requests r ON r.id=i.request_id WHERE r.state='READY' AND r.expires_at<=now() AND i.state='READY' ORDER BY i.id LIMIT $1",[limit])).rows;
  for(const i of expired)await this.cleanItem(i,'RESTORE_STAGE_EXPIRED');
  await this.db.query("UPDATE restore_requests r SET state='EXPIRED',updated_at=now() WHERE state='READY' AND expires_at<=now() AND NOT EXISTS(SELECT 1 FROM restore_request_items i WHERE i.request_id=r.id AND i.state='READY')");
  return{expired:expired.length};
 }
 private async cleanItem(i:any,action:string){
  if(i.stage_key&&i.stage_version_id){this.assertStage(i.stage_binding);await this.audit(this.db,'WORKER',action,i.request_id,i.id,'REQUESTED');await this.storage.deleteObject(i.stage_key,i.stage_version_id);}
  await this.db.transaction(async c=>{const u=await c.query("UPDATE restore_request_items SET state='CLEANED',cleaned_at=now(),lease_id=NULL,updated_at=now() WHERE id=$1 AND state<>'CLEANED' RETURNING id",[i.id]);if(u.rowCount)await this.audit(c,'WORKER',action,i.request_id,i.id,'DELETED');});
 }
 // Account deletion: removes every staged copy and closes open requests.
 async purgeUser(userId:string,limit=200){
  await this.db.query("UPDATE restore_requests SET state='CANCELLED',updated_at=now() WHERE user_id=$1 AND state IN('QUOTED','PAYMENT_REQUIRED')",[userId]);
  await this.db.query("UPDATE restore_requests SET state='EXPIRED',expires_at=COALESCE(expires_at,now()),ready_at=COALESCE(ready_at,now()),updated_at=now() WHERE user_id=$1 AND state IN('RESTORING','READY')",[userId]);
  const rows=(await this.db.query("SELECT id,request_id,stage_key,stage_version_id,stage_binding FROM restore_request_items WHERE user_id=$1 AND state<>'CLEANED' ORDER BY id LIMIT $2",[userId,limit])).rows;
  for(const i of rows)await this.cleanItem(i,'RESTORE_STAGE_DELETE');
  return Number((await this.db.query("SELECT count(*)::int n FROM restore_request_items WHERE user_id=$1 AND state<>'CLEANED'",[userId])).rows[0]!.n);
 }
}
