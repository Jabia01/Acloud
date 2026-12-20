'use client';
import React,{useEffect,useRef,useState} from 'react';
import Link from 'next/link';
import {signInPath} from '../lib/login-recovery';
import {money,safePaymentUrl} from '../lib/billing';
import {type ArchivedFile,type Restore,MAX_RESTORE_ITEMS,gb,quoteBody,restoreDownloadPath,restoreStateLabel} from '../lib/restores';
const date=(v:string|null)=>v?new Intl.DateTimeFormat('en-GB',{day:'numeric',month:'short',year:'numeric'}).format(new Date(v)):'—';
async function call(path:string,init?:RequestInit){
 const r=await fetch(`/api/restores/${path}`,{cache:'no-store',credentials:'same-origin',...init,...(init?.body?{headers:{'Content-Type':'application/json'}}:{})});
 if(r.status===401){window.location.replace(signInPath(window.location.pathname));throw new Error('Authentication required');}
 const d=await r.json().catch(()=>null);return{status:r.status,ok:r.ok,data:d};
}
export function RestoreRequestCard({request,onPay,onRefresh,busy}:{request:Restore;onPay?:(id:string)=>void;onRefresh?:(id:string)=>void;busy?:boolean}){
 return <article className="restore-request" aria-label={`Restore of ${request.itemCount} files`}>
  <h3>{request.itemCount} {request.itemCount===1?'file':'files'} · {gb(request.totalBytes)}{request.kind==='LOST_PHONE'?' · Lost-phone restore':''}</h3>
  <p><strong>{restoreStateLabel[request.state]??'Status unavailable'}</strong></p>
  {request.state==='PAYMENT_REQUIRED'&&<p>{gb(request.allowanceBytes)} free this month, {gb(request.paidBytes)} at ₦100/GB · {money(request.amountMinor,request.currency)}</p>}
  {request.state==='READY'&&request.expiresAt&&<p>Downloads available until {date(request.expiresAt)}.</p>}
  {request.state==='READY'&&request.items&&<ul className="restore-downloads">{request.items.filter(i=>i.state==='READY').map((i,n)=><li key={i.assetId}><a className="secondary-button" href={restoreDownloadPath(request.id,i.assetId)}>Download file {n+1} · {gb(i.sizeBytes)}</a></li>)}</ul>}
  {request.state==='PAYMENT_REQUIRED'&&onPay&&<button disabled={busy} onClick={()=>onPay(request.id)}>Pay {money(request.amountMinor,request.currency)}</button>}
  {['RESTORING','READY','PAYMENT_REQUIRED'].includes(request.state)&&onRefresh&&<button className="secondary-button" disabled={busy} onClick={()=>onRefresh(request.id)}>{request.state==='READY'?'Show downloads':'Refresh status'}</button>}
 </article>;
}
export function RestorePanel(){
 const[files,setFiles]=useState<ArchivedFile[]>([]),[cursor,setCursor]=useState<string|null>(null),[open,setOpen]=useState(true),[requests,setRequests]=useState<Restore[]>([]),[selected,setSelected]=useState<Set<string>>(new Set()),[lostPhone,setLostPhone]=useState(false),[quote,setQuote]=useState<Restore|null>(null),[loading,setLoading]=useState(true),[busy,setBusy]=useState(false),[error,setError]=useState(''),[message,setMessage]=useState('');
 const checked=useRef(false);
 async function loadFiles(after?:string){const r=await call(`archived${after?`?cursor=${after}`:''}`);if(!r.ok)throw new Error(r.data?.message||'Restores are unavailable. Please try again.');setFiles(f=>after?[...f,...r.data.items]:r.data.items);setCursor(r.data.nextCursor??null);setOpen(r.data.restoresOpen!==false);}
 async function loadRequests(){const r=await call('list');if(!r.ok)throw new Error(r.data?.message||'Restores are unavailable. Please try again.');setRequests(r.data);return r.data as Restore[];}
 async function refresh(id:string){setBusy(true);setError('');try{const r=await call(id);if(!r.ok)throw new Error(r.data?.message||'Restores are unavailable. Please try again.');setRequests(list=>list.map(x=>x.id===id?r.data:x));}catch(e){setError((e as Error).message);}finally{setBusy(false);}}
 useEffect(()=>{let active=true;Promise.all([loadFiles(),loadRequests()]).then(async([,list])=>{
  // People come back here from Paystack: the server checks each waiting payment itself.
  if(checked.current)return;checked.current=true;
  for(const r of list.filter(x=>x.state==='PAYMENT_REQUIRED')){const v=await call(`${r.id}/payment/verify`,{method:'POST',body:'{}'});if(active&&v.ok){setRequests(l=>l.map(x=>x.id===r.id?v.data:x));if(v.data.state==='RESTORING')setMessage('Payment confirmed. Your files are being restored and will be ready within 48 hours.');}}
 }).catch(e=>{if(active)setError((e as Error).message);}).finally(()=>{if(active)setLoading(false);});return()=>{active=false;};},[]);
 function toggle(id:string){setQuote(null);setSelected(s=>{const n=new Set(s);if(n.has(id))n.delete(id);else if(n.size<MAX_RESTORE_ITEMS)n.add(id);return n;});}
 async function getQuote(){setBusy(true);setError('');setMessage('');try{const r=await call('quote',{method:'POST',body:JSON.stringify(quoteBody([...selected],lostPhone))});if(!r.ok)throw new Error(r.data?.message||'Restores are unavailable. Please try again.');setQuote(r.data);}catch(e){setError((e as Error).message);}finally{setBusy(false);}}
 async function pay(id:string){setBusy(true);setError('');try{const r=await call(`${id}/checkout`,{method:'POST',body:'{}'});const url=r.ok?safePaymentUrl(r.data?.checkoutUrl):null;if(!url)throw new Error(r.data?.message||'Payment unavailable. Please try again.');window.location.assign(url);}catch(e){setError((e as Error).message);setBusy(false);}}
 async function confirm(){if(!quote)return;setBusy(true);setError('');try{const r=await call(`${quote.id}/confirm`,{method:'POST',body:'{}'});
  if(r.status===402&&r.data?.restore){setQuote(null);setSelected(new Set());await loadRequests();await pay(r.data.restore.id);return;}
  if(!r.ok)throw new Error(r.data?.message||'Restores are unavailable. Please try again.');setQuote(null);setSelected(new Set());setMessage('Restore started. Your files will be ready to download within 48 hours.');await loadRequests();}catch(e){setError((e as Error).message);}finally{setBusy(false);}}
 const selectedBytes=files.filter(f=>selected.has(f.assetId)).reduce((n,f)=>n+f.sizeBytes,0);
 return <main className="restore-page"><h1 id="page-title">Restore from archive</h1>
  <p>Files in archive storage are kept safe in cold storage. Choose the files you want back and they will be ready to download within 48 hours. Each month includes free restores; anything above that costs ₦100 per GB, and you see the price before you confirm.</p>
  {!open&&<p role="status">Restores are paused for a short while. Your files are safe; please check back later.</p>}
  {message&&<p role="status">{message}</p>}{error&&<p role="alert">{error}</p>}
  {loading?<p>Loading your archived files…</p>:<>
  <section aria-labelledby="restore-requests"><h2 id="restore-requests">Your restores</h2>{requests.length?requests.map(r=><RestoreRequestCard key={r.id} request={r} busy={busy} onPay={pay} onRefresh={refresh}/>):<p>No restores yet.</p>}</section>
  <section aria-labelledby="restore-files"><h2 id="restore-files">Archived files</h2>
   {files.length?<><ul className="restore-files">{files.map(f=><li key={f.assetId}><label><input type="checkbox" checked={selected.has(f.assetId)} disabled={!open||busy} onChange={()=>toggle(f.assetId)}/> {f.mediaType==='video'?'Video':'Photo'} · saved {date(f.protectedAt)} · {gb(f.sizeBytes)}</label></li>)}</ul>
   {cursor&&<button className="secondary-button" disabled={busy} onClick={()=>{setBusy(true);loadFiles(cursor).catch(e=>setError((e as Error).message)).finally(()=>setBusy(false));}}>Show more files</button>}</>:<p>None of your files are in archive storage yet. Everything you back up is ready to view in <Link href="/photos">Photos</Link> and <Link href="/videos">Videos</Link>.</p>}
  </section>
  {files.length>0&&<section aria-labelledby="restore-quote"><h2 id="restore-quote">Get your files back</h2>
   <p>{selected.size} selected · {gb(selectedBytes)}{selected.size>=MAX_RESTORE_ITEMS?` · up to ${MAX_RESTORE_ITEMS} files per restore`:''}</p>
   <label><input type="checkbox" checked={lostPhone} disabled={busy} onChange={e=>{setLostPhone(e.target.checked);setQuote(null);}}/> I lost my phone (once a year, no daily limit)</label>
   <p><button disabled={!open||busy||!selected.size} onClick={()=>void getQuote()}>See the price</button></p>
   {quote&&<div className="restore-quote" aria-live="polite"><p><strong>{gb(quote.totalBytes)}</strong> to restore. {gb(quote.allowanceBytes)} comes from your free monthly restores{quote.paidBytes>0?`, ${gb(quote.paidBytes)} at ₦100/GB`:''}.</p><p>{quote.amountMinor>0?`Total: ${money(quote.amountMinor,quote.currency)}. You pay securely with Paystack, then the restore starts.`:'No charge.'} Ready within {quote.readyWithinHours} hours. This price is held until {date(quote.quoteExpiresAt)}.</p><button disabled={busy} onClick={()=>void confirm()}>{quote.amountMinor>0?`Pay ${money(quote.amountMinor,quote.currency)} and restore`:'Restore these files'}</button></div>}
  </section>}</>}
 </main>;
}
