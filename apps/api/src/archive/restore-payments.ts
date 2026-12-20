import {BadRequestException,ConflictException,ForbiddenException,Inject,Injectable,NotFoundException,ServiceUnavailableException} from '@nestjs/common';
import {randomUUID} from 'node:crypto';
import {ownerPaymentTestConfiguration} from '../../../../infrastructure/railway/owner-payment-test.cjs';
import {DatabaseService} from '../database.service';
import type {Principal} from '../auth/auth.service';
import {BillingProvider,safeCheckoutUrl,type VerifiedPayment} from '../billing/provider';
import {paymentConfiguration} from '../billing/configuration';
import {billingAudit} from '../billing/entitlement';
import {DurableJobs} from '../hardening/jobs';
export const RESTORE_REFERENCE=/^restore-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
// ACL-007 step 2b: one-off Paystack payment for restore GB above the free allowance.
// The restore starts only after the server verifies the payment with Paystack.
@Injectable() export class RestorePaymentService{
 private readonly jobs:DurableJobs;
 constructor(@Inject(DatabaseService)private db:DatabaseService,@Inject(BillingProvider)private provider:BillingProvider){this.jobs=new DurableJobs(db);}
 private privateTest(userId:string){const cfg=ownerPaymentTestConfiguration();if(cfg&&(!cfg.active||cfg.account!==userId))throw new ForbiddenException('Private payment test is limited to the approved account');}
 // Opens (or reuses) the checkout for a request in PAYMENT_REQUIRED. The amount is fixed here.
 async checkout(p:Principal,requestId:string){
  const cfg=paymentConfiguration();if(!cfg.checkoutEnabled)throw new ServiceUnavailableException('Billing unavailable');if(!p.deviceId)throw new ForbiddenException('Device session required');this.privateTest(p.userId);
  const intent=await this.db.transaction(async c=>{
   const u=(await c.query('SELECT email,status,privacy_state FROM users WHERE id=$1 FOR UPDATE',[p.userId])).rows[0];if(!u||u.status!=='ACTIVE'||u.privacy_state!=='ACTIVE')throw new ForbiddenException('Account unavailable');
   const r=(await c.query('SELECT * FROM restore_requests WHERE id=$1 AND user_id=$2 FOR UPDATE',[requestId,p.userId])).rows[0];if(!r)throw new NotFoundException();
   if(r.state!=='PAYMENT_REQUIRED')throw new ConflictException('This restore does not need payment');
   const open=(await c.query("SELECT * FROM restore_payments WHERE request_id=$1 AND status='PENDING' FOR UPDATE",[r.id])).rows[0];
   if(open&&Number(open.amount_minor)===Number(r.amount_minor)&&open.authorization_url&&Date.now()-new Date(open.created_at).getTime()<30*60000)return{url:open.authorization_url as string};
   if(open)await c.query("UPDATE restore_payments SET status='ABANDONED',authorization_url=NULL,updated_at=now() WHERE id=$1",[open.id]);
   if(Number(r.amount_minor)<=0||Number(r.paid_bytes)<=0)throw new ConflictException('This restore does not need payment');
   const id=randomUUID(),reference='restore-'+id;
   await c.query('INSERT INTO restore_payments(id,request_id,user_id,provider_reference,amount_minor,paid_bytes,currency,environment) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',[id,r.id,p.userId,reference,r.amount_minor,r.paid_bytes,r.currency,cfg.environment]);
   await billingAudit(c,p.userId,'RESTORE_CHECKOUT_STARTED',reference,{amountMinor:Number(r.amount_minor)});
   return{id,reference,email:u.email as string,amount:String(r.amount_minor),currency:r.currency as string};
  });
  if('url' in intent)return{checkoutUrl:intent.url};
  let url:string;try{url=await this.provider.initializeCheckout(intent.email,intent.reference,{amount_minor:intent.amount,currency:intent.currency,provider_plan_code:'',billing_interval:'ONE_OFF',environment:cfg.environment},'/billing/success');}catch{await this.db.query("UPDATE restore_payments SET status='ABANDONED',updated_at=now() WHERE id=$1 AND status='PENDING'",[intent.id]);throw new ServiceUnavailableException('Checkout unavailable');}
  if(!safeCheckoutUrl(url))throw new ServiceUnavailableException('Checkout unavailable');
  await this.db.query("UPDATE restore_payments SET authorization_url=$2,updated_at=now() WHERE id=$1 AND status='PENDING'",[intent.id,url]);
  return{checkoutUrl:url};
 }
 private evidence(v:VerifiedPayment,row:any){if(v.reference!==row.provider_reference||!v.id||v.id==='undefined'||v.currency!==row.currency||Number(v.amount)!==Number(row.amount_minor)||String(v.domain).toUpperCase()!==row.environment||v.status==='success'&&(!Number.isFinite(Date.parse(v.paidAt))||Date.parse(v.paidAt)>Date.now()+60000))throw new BadRequestException('Payment evidence mismatch');}
 // Verifies with Paystack and, on success, starts the restore exactly once.
 // Safe to call from the webhook, the client and the sweep: the payment row is the lock.
 async settle(reference:string):Promise<boolean>{
  if(typeof reference!=='string'||!RESTORE_REFERENCE.test(reference))throw new BadRequestException('Invalid payment event');
  const row=(await this.db.query('SELECT * FROM restore_payments WHERE provider_reference=$1',[reference])).rows[0];if(!row)return false;
  if(row.status!=='PENDING'&&row.status!=='ABANDONED')return true;
  const privateTest=ownerPaymentTestConfiguration();if(privateTest&&(!privateTest.active||privateTest.account!==row.user_id))return false;
  const v=await this.provider.verifyTransaction(reference);
  if(!['success','failed','abandoned'].includes(v.status))return false;this.evidence(v,row);
  return this.db.transaction(async c=>{
   const u=(await c.query('SELECT id,status,privacy_state FROM users WHERE id=$1 FOR UPDATE',[row.user_id])).rows[0];
   const pay=(await c.query('SELECT * FROM restore_payments WHERE id=$1 FOR UPDATE',[row.id])).rows[0];if(pay.status!=='PENDING'&&pay.status!=='ABANDONED')return true;
   if(v.status!=='success'){await c.query('UPDATE restore_payments SET status=$2,authorization_url=NULL,updated_at=now() WHERE id=$1',[pay.id,v.status==='failed'?'FAILED':'ABANDONED']);if(v.status==='failed'){await c.query("INSERT INTO billing_transactions(id,user_id,provider_reference,provider_transaction_id,amount_minor,currency,status) VALUES($1,$2,$3,$4,$5,$6,'FAILED') ON CONFLICT DO NOTHING",[randomUUID(),pay.user_id,reference,v.id,v.amount,v.currency]);await billingAudit(c,pay.user_id,'RESTORE_PAYMENT_FAILED',reference);}return true;}
   await c.query("INSERT INTO billing_transactions(id,user_id,provider_reference,provider_transaction_id,amount_minor,currency,status,paid_at) VALUES($1,$2,$3,$4,$5,$6,'SUCCESS',$7) ON CONFLICT DO NOTHING",[randomUUID(),pay.user_id,reference,v.id,v.amount,v.currency,v.paidAt]);
   const r=(await c.query('SELECT * FROM restore_requests WHERE id=$1 AND user_id=$2 FOR UPDATE',[pay.request_id,pay.user_id])).rows[0];
   // Money taken but nothing to start (account closing, request cancelled, or already paid): keep for staff review and refund.
   const already=(await c.query("SELECT id FROM restore_payments WHERE request_id=$1 AND status IN('PAID','REVIEW')",[pay.request_id])).rowCount;
   if(!u||u.status!=='ACTIVE'||u.privacy_state!=='ACTIVE'||r.state!=='PAYMENT_REQUIRED'||already||Number(pay.amount_minor)!==Number(r.amount_minor)){await c.query("UPDATE restore_payments SET status='REVIEW',provider_transaction_id=$2,paid_at=$3,authorization_url=NULL,updated_at=now() WHERE id=$1",[pay.id,v.id,v.paidAt]);await billingAudit(c,pay.user_id,'RESTORE_PAYMENT_REVIEW',reference,{amountMinor:Number(v.amount)});return true;}
   await c.query("UPDATE restore_payments SET status='PAID',provider_transaction_id=$2,paid_at=$3,authorization_url=NULL,updated_at=now() WHERE id=$1",[pay.id,v.id,v.paidAt]);
   // Paid GB cover the paid part; the rest comes from this month's allowance, even if it has since been used.
   const paidBytes=Math.min(Number(r.total_bytes),Number(pay.paid_bytes)),allowance=Number(r.total_bytes)-paidBytes;
   if(allowance>0)await c.query(`INSERT INTO restore_usage(user_id,month,bytes) VALUES($1,date_trunc('month',now() AT TIME ZONE 'UTC')::date,$2) ON CONFLICT(user_id,month) DO UPDATE SET bytes=restore_usage.bytes+EXCLUDED.bytes`,[pay.user_id,allowance]);
   await c.query("UPDATE restore_requests SET state='RESTORING',allowance_bytes=$2,paid_bytes=$3,confirmed_at=now(),updated_at=now() WHERE id=$1",[r.id,allowance,paidBytes]);
   for(const i of(await c.query('SELECT asset_id FROM restore_request_items WHERE request_id=$1',[r.id])).rows)await this.jobs.enqueue('ARCHIVE_RESTORE',r.id+':'+i.asset_id+':paid',{userId:pay.user_id,requestId:r.id,assetId:i.asset_id},c);
   await billingAudit(c,pay.user_id,'RESTORE_PAYMENT_VERIFIED',reference,{amountMinor:Number(v.amount)});
   await c.query("INSERT INTO security_audit(id,actor_type,actor_id,action,target_type,target_id,correlation_id,outcome) VALUES($1,'ACCOUNT',$2,'RESTORE_STARTED','restore',$3,$3,'REQUESTED')",[randomUUID(),pay.user_id,r.id]);
   return true;
  });
 }
 // Client return path: the person comes back from Paystack and asks for a check.
 async verify(p:Principal,requestId:string){const pay=(await this.db.query("SELECT provider_reference FROM restore_payments WHERE request_id=$1 AND user_id=$2 AND status IN('PENDING','ABANDONED') ORDER BY created_at DESC LIMIT 1",[requestId,p.userId])).rows[0];if(pay)await this.settle(pay.provider_reference).catch(()=>false);return(await this.db.query('SELECT state FROM restore_requests WHERE id=$1 AND user_id=$2',[requestId,p.userId])).rows[0]?.state??null;}
 // Missed webhooks: re-check checkouts that are a few minutes old, for up to a day.
 async reconcile(limit=50){const rows=(await this.db.query("SELECT provider_reference FROM restore_payments WHERE status='PENDING' AND created_at<now()-interval '5 minutes' AND created_at>now()-interval '1 day' ORDER BY updated_at LIMIT $1",[limit])).rows;let settled=0;for(const r of rows){try{if(await this.settle(r.provider_reference))settled++;}catch{}await this.db.query('UPDATE restore_payments SET updated_at=now() WHERE provider_reference=$1',[r.provider_reference]);}await this.db.query("UPDATE restore_payments SET status='ABANDONED',authorization_url=NULL,updated_at=now() WHERE status='PENDING' AND created_at<=now()-interval '1 day'");return{checked:rows.length,settled};}
}
