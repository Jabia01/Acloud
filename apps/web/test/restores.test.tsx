import {test} from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {restoreRoute,restoreDownloadPath,quoteBody,gb,MAX_RESTORE_ITEMS} from '../lib/restores';
import {upstreamDownloadPath} from '../lib/media-download';
import {RestorePanel,RestoreRequestCard} from '../components/restores';
const id='12345678-1234-4123-8123-123456789abc',asset='87654321-4321-4321-8321-cba987654321';
test('restore proxy allowlists only the restore paths',()=>{
 assert.equal(restoreRoute('GET',['list'],''),'/restores');
 assert.equal(restoreRoute('GET',['archived'],''),'/restores/archived');
 assert.equal(restoreRoute('GET',['archived'],`?cursor=${id}`),`/restores/archived?cursor=${id}`);
 assert.equal(restoreRoute('GET',[id],''),`/restores/${id}`);
 assert.equal(restoreRoute('POST',['quote'],''),'/restores/quote');
 assert.equal(restoreRoute('POST',[id,'confirm'],''),`/restores/${id}/confirm`);
 assert.equal(restoreRoute('POST',[id,'checkout'],''),`/restores/${id}/checkout`);
 assert.equal(restoreRoute('POST',[id,'payment','verify'],''),`/restores/${id}/payment/verify`);
 for(const [m,s,q] of [['GET',[],''],['GET',['archived'],'?cursor=x'],['GET',['archived'],`?cursor=${id}&limit=5`],['GET',['list'],'?a=1'],['POST',[id,'items',asset,'download'],''],['POST',['..','quote'],''],['GET',['quote'],''],['POST',['quote'],'?x=1'],['DELETE',[id],''],['POST',['not-a-uuid','confirm'],'']] as const)assert.equal(restoreRoute(m,[...s],q),null);
});
test('restored file downloads go through the fresh-grant download route only',()=>{
 assert.equal(restoreDownloadPath(id,asset),`/api/media-download/restores/${id}/items/${asset}`);
 assert.throws(()=>restoreDownloadPath('x',asset));
 assert.equal(upstreamDownloadPath(['restores',id,'items',asset]),`/restores/${id}/items/${asset}/download`);
 assert.equal(upstreamDownloadPath(['restores',id,'items','x']),null);
});
test('quote body de-duplicates and caps selections',()=>{
 assert.deepEqual(quoteBody([id,id]),{assetIds:[id]});
 assert.deepEqual(quoteBody([id],true),{assetIds:[id],kind:'LOST_PHONE'});
 assert.throws(()=>quoteBody([]));
 assert.throws(()=>quoteBody(Array.from({length:MAX_RESTORE_ITEMS+1},(_,i)=>`12345678-1234-4123-8123-${String(i).padStart(12,'0')}`)));
 assert.equal(gb(2.5e9),'2.5 GB');
});
const base={id,kind:'STANDARD' as const,itemCount:2,totalBytes:3e9,allowanceBytes:2e9,paidBytes:1e9,amountMinor:10000,currency:'NGN',quoteExpiresAt:'2026-12-21T00:00:00Z',readyAt:null,expiresAt:null,readyWithinHours:48};
test('restore cards show the price and ready downloads',()=>{
 const pay=renderToStaticMarkup(<RestoreRequestCard request={{...base,state:'PAYMENT_REQUIRED'}} onPay={()=>{}}/>);
 assert.match(pay,/Waiting for payment/);assert.match(pay,/₦100\/GB/);assert.match(pay,/Pay/);
 const ready=renderToStaticMarkup(<RestoreRequestCard request={{...base,state:'READY',expiresAt:'2026-12-28T00:00:00Z',items:[{assetId:asset,state:'READY',sizeBytes:1e9},{assetId:id,state:'FAILED',sizeBytes:1e9}]}}/>);
 assert.match(ready,new RegExp(`/api/media-download/restores/${id}/items/${asset}`));assert.equal((ready.match(/Download file/g)||[]).length,1);
});
test('restore page shell explains the wait and the price before loading',()=>{
 const html=renderToStaticMarkup(<RestorePanel/>);
 assert.match(html,/Restore from archive/);assert.match(html,/48 hours/);assert.match(html,/₦100 per GB/);assert.ok(!/localStorage|sk_test|sessionToken/.test(html));
});
