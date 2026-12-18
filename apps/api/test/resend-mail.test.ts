import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {ResendAccountMailer,LocalAccountMailer,senderAddress} from '../src/auth/mail';
import {DurableEmailQueue,sealMail} from '../src/hardening/email';
test('Resend uses fixed HTTPS endpoint, fragment links, and suppresses provider errors',async()=>{
 const previous={...process.env},transport=globalThis.fetch;
 try{
 Object.assign(process.env,{EMAIL_PROVIDER:'resend',RESEND_API_KEY:'re_'+randomBytes(24).toString('hex'),SMTP_FROM:'accounts@notify.unit.test',WEB_ORIGIN:'https://staging.unit.test'});
 const token=randomBytes(32).toString('base64url');let calls=0;
 globalThis.fetch=async(url,options)=>{calls++;assert.equal(url,'https://api.resend.com/emails');assert.equal(options?.redirect,'error');assert.ok(options?.signal);assert.equal(options?.method,'POST');const body=JSON.parse(String(options?.body));assert.deepEqual(body.to,['owner@unit.test']);assert.ok(body.text.includes('/verify-email#token='+token));assert.equal(body.from,'Account Service <accounts@notify.unit.test>');return new Response(JSON.stringify({id:'generated-id'}),{status:200});};
 await new LocalAccountMailer().send({to:'owner@unit.test',kind:'verify',token});assert.equal(calls,1);
 process.env.MFA_ENCRYPTION_KEY=randomBytes(32).toString('hex');const id='generated-mail-id';let markedSent=false;const db={query:async(sql:string)=>{if(sql.startsWith('SELECT'))return{rows:[{id,user_id:null,kind:'verify',encrypted_payload:sealMail({to:'owner@unit.test',kind:'verify',token},id)}]};markedSent=sql.includes("state='SENT'");return{rows:[]};}};await new DurableEmailQueue(db as any,{} as any).deliver(id);assert.equal(calls,2);assert.equal(markedSent,true);
 globalThis.fetch=async()=>new Response(JSON.stringify({message:token}),{status:403});
 await assert.rejects(new ResendAccountMailer().send({to:'owner@unit.test',kind:'verify',token}),{message:'Email delivery unavailable'});
 globalThis.fetch=async()=>new Response('{}',{status:200});
 await assert.rejects(new ResendAccountMailer().send({to:'owner@unit.test',kind:'verify',token}),{message:'Email delivery unavailable'});
 process.env.WEB_ORIGIN='http://unsafe.unit.test';calls=0;globalThis.fetch=async()=>{calls++;throw Error('unexpected');};
 await assert.rejects(new ResendAccountMailer().send({to:'owner@unit.test',kind:'verify',token}));assert.equal(calls,0);
 }finally{globalThis.fetch=transport;for(const key of Object.keys(process.env))if(!(key in previous))delete process.env[key];Object.assign(process.env,previous);}
});
test('SMTP_FROM accepts a bare address or "Name <address>" and rejects anything else',async()=>{
 assert.equal(senderAddress('no-reply@mail.unit.test'),'no-reply@mail.unit.test');
 assert.equal(senderAddress('Acloud <no-reply@mail.unit.test>'),'no-reply@mail.unit.test');
 for(const bad of [undefined,'','Acloud','a@b','x@y.test\r\nBcc: z@y.test','A <b> <c@d.test>','<>'])assert.equal(senderAddress(bad),undefined,String(bad));
 const previous={...process.env},transport=globalThis.fetch;
 try{
  Object.assign(process.env,{EMAIL_PROVIDER:'resend',RESEND_API_KEY:'re_'+randomBytes(24).toString('hex'),SMTP_FROM:'Acloud <no-reply@mail.unit.test>',WEB_ORIGIN:'https://staging.unit.test'});
  let from='';globalThis.fetch=async(_url,options)=>{from=JSON.parse(String(options?.body)).from;return new Response(JSON.stringify({id:'generated-id'}),{status:200});};
  await new ResendAccountMailer().send({to:'owner@unit.test',kind:'verify',token:randomBytes(32).toString('base64url')});
  assert.equal(from,'Account Service <no-reply@mail.unit.test>');
 }finally{globalThis.fetch=transport;process.env=previous;}
});
