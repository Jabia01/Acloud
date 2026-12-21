import { Injectable } from '@nestjs/common';
import type {PoolClient} from 'pg';
import * as nodemailer from 'nodemailer';

export interface AccountMail { to: string; kind: 'verify' | 'reset' | 'security' | 'billing' | 'deletion' | 'invite' | 'storage'; token: string; lifecycleEvent?: 'REQUESTED' | 'CANCELLED' | 'PARTIAL' | 'COMPLETED' }
// SMTP_FROM may be a bare address or "Name <address>"; the app adds its own display
// name, so only the address is used. Returns undefined for anything else.
export function senderAddress(value:string|undefined):string|undefined{if(!value||/[\r\n]/.test(value))return undefined;const m=/^[^<>]*<([^<>\s]+)>\s*$/.exec(value.trim()),address=m?m[1]!:value.trim();return /^[^\s@<>",]+@[^\s@<>",]+\.[^\s@<>",]+$/.test(address)?address:undefined;}
export abstract class AccountMailer { abstract send(message: AccountMail): Promise<void>; enqueueInTransaction?(message:AccountMail,client:PoolClient,userId:string):Promise<void>; }

@Injectable()
export class LocalAccountMailer extends AccountMailer {
  async send(message: AccountMail): Promise<void> {
    // No production provider exists yet. Never silently send via a dev sink in production.
    if(process.env.EMAIL_PROVIDER==='resend')return new ResendAccountMailer().send(message);
    if(process.env.EMAIL_PROVIDER==='smtp')return new SMTPAccountMailer().send(message);
    if (process.env.NODE_ENV === 'production' || process.env.DEV_MAIL_ENABLED !== 'true') throw new Error('Mail transport unavailable');
    const host = process.env.DEV_SMTP_HOST || '127.0.0.1';
    if (!['127.0.0.1', 'localhost', 'mail'].includes(host)) throw new Error('Local mail sink required');
    const base = process.env.WEB_BASE_URL || 'http://localhost:3000';
    const url = new URL(message.kind === 'verify' ? '/verify-email' : '/reset-password', base);
    // Fragments are never sent in HTTP requests or referrers, avoiding access-log leaks.
    url.hash = new URLSearchParams({ token: message.token }).toString();
    const transport = nodemailer.createTransport({ host, port: 1025, secure: false, connectionTimeout: 2000, socketTimeout: 3000, logger: false, debug: false });
    try {
      await transport.sendMail({ from: 'Account Service <accounts@example.invalid>', to: message.to, subject: message.kind === 'verify' ? 'Verify your email' : 'Reset your password', text: `Open this single-use link:\n${url.href}\nIf you did not request this, ignore this message.` });
    } finally { transport.close(); }
  }
}

// Test transport only; never registered by the application or exposed by an API.
export class MemoryAccountMailer extends AccountMailer {
  readonly messages: AccountMail[] = [];
  async send(message: AccountMail) { this.messages.push(message); }
}

export function betaEmailLink(message:AccountMail,originValue:string){const origin=new URL(originValue);if(origin.protocol!=='https:'||origin.username||origin.password||origin.pathname!=='/'||origin.search||origin.hash)throw new Error('Unsafe email origin');const u=new URL(message.kind==='invite'?'/beta/invite':message.kind==='verify'?'/verify-email':'/reset-password',origin);u.hash=new URLSearchParams({token:message.token}).toString();return u.href;}

@Injectable() export class SMTPAccountMailer extends AccountMailer{
 async send(message:AccountMail){
  if(process.env.EMAIL_PROVIDER!=='smtp'||process.env.SMTP_TLS!=='true'||!process.env.SMTP_HOST||!process.env.SMTP_USER||!process.env.SMTP_PASSWORD||!process.env.SMTP_FROM)throw new Error('Email unavailable');
  const port=Number(process.env.SMTP_PORT??465);if(![465,587].includes(port)||!senderAddress(process.env.SMTP_FROM))throw new Error('Unsafe email configuration');
  const origin=new URL(process.env.WEB_ORIGIN??'');if(origin.protocol!=='https:'||origin.username||origin.password)throw new Error('Unsafe email origin');
  const text=accountText(message,origin.href);
  const transport=nodemailer.createTransport({host:process.env.SMTP_HOST,port,secure:port===465,requireTLS:true,tls:{rejectUnauthorized:true},auth:{user:process.env.SMTP_USER,pass:process.env.SMTP_PASSWORD},logger:false,debug:false,connectionTimeout:5000,socketTimeout:10000});
  try{await transport.sendMail({from:{name:'Account Service',address:senderAddress(process.env.SMTP_FROM)!},to:message.to,subject:'Account '+message.kind,text});}finally{transport.close();}
 }
}

function accountText(message:AccountMail,originValue:string){
  let text='An account '+message.kind+' event occurred. Sign in through your trusted account website to review it.';
  if(message.kind==='deletion'){const messages={REQUESTED:'Account deletion was requested. Your sessions were revoked and renewal is being stopped. Cloud data is retained during the cancellation window. Use the cancellation details you saved on your trusted account website. Your device Photos are unchanged.',CANCELLED:'Account deletion was cancelled. Sign in again. Subscription renewal remains cancelled. Your device Photos are unchanged.',PARTIAL:'Account deletion requires further processing. Access remains restricted. Completed steps are recorded and remaining steps are being retried or reviewed. Your device Photos are unchanged.',COMPLETED:'Your account deletion completed. Cloud objects covered by the verified deletion inventory were removed. Necessary billing, security and deletion evidence may be retained according to the reviewed policy. Your device Photos are unchanged.'};if(!message.lifecycleEvent)throw new Error('Lifecycle notification unavailable');text=messages[message.lifecycleEvent];}
  // ACL-007 step 3b: fixed wording; the token carries only the move date (YYYY-MM-DD).
  if(message.kind==='storage'){if(!/^\d{4}-\d{2}-\d{2}$/.test(message.token))throw new Error('Invalid storage notice');text='Your free Acloud plan keeps recent photos and videos ready to download. From '+message.token+', full-quality copies of files saved more than 90 days ago move to cold storage. They stay safe and you still see their previews. To download one you request it on the website and it is ready within 48 hours; restores cost ₦100 per GB and you see the price before you confirm. Nothing is removed from your phone. To keep instant access to everything, choose a Regular plan on the Acloud website before that date.';}
  if(['verify','reset','invite'].includes(message.kind)){text='Open this single-use link: '+betaEmailLink(message,originValue)+'\nIf you did not request this, ignore this message.';}
  return text;
}

@Injectable() export class ResendAccountMailer extends AccountMailer{
 async send(message:AccountMail){
  const key=process.env.RESEND_API_KEY,from=senderAddress(process.env.SMTP_FROM);
  if(process.env.EMAIL_PROVIDER!=='resend'||!key||!/^re_[A-Za-z0-9_-]+$/.test(key)||!from)throw new Error('Email unavailable');
  const text=accountText(message,process.env.WEB_ORIGIN??'');
  try{
   const response=await fetch('https://api.resend.com/emails',{method:'POST',redirect:'error',signal:AbortSignal.timeout(7000),headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'},body:JSON.stringify({from:'Account Service <'+from+'>',to:[message.to],subject:'Account '+message.kind,text})});
   if(!response.ok)throw new Error();
   const result:unknown=await response.json();
   if(!result||typeof result!=='object'||!('id' in result)||typeof result.id!=='string'||!result.id)throw new Error();
  }catch{throw new Error('Email delivery unavailable');}
 }
}
