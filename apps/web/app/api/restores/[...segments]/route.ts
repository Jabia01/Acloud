import {cookies} from 'next/headers';
import {NextResponse} from 'next/server';
import {SESSION_COOKIE,cookieOptions,sameOrigin} from '../../../../lib/auth-proxy';
import {restoreRoute} from '../../../../lib/restores';
import {safePaymentUrl} from '../../../../lib/billing';
import {apiFetcher} from '../../../../lib/client-ip';
const reply=(body:unknown,status:number)=>NextResponse.json(body,{status,headers:{'Cache-Control':'private, no-store','Referrer-Policy':'no-referrer'}});
// Only fixed server messages are shown; anything else becomes a generic message.
const safe=['Restores are paused','Choose between 1 and 1000 items','Some items are not in the archive','Daily restore limit reached','Lost-phone restore already used this year','Quote expired','Quote no longer valid','This restore does not need payment','Billing unavailable','Payment required','Account unavailable'];
async function handle(request:Request,context:{params:Promise<{segments?:string[]}>}){
 const path=restoreRoute(request.method,(await context.params).segments??[],new URL(request.url).search);if(!path)return reply({message:'Not found'},404);
 if(request.method==='POST'&&(!sameOrigin(request)||!request.headers.get('content-type')?.startsWith('application/json')))return reply({message:'Request rejected'},403);
 const store=await cookies(),token=store.get(SESSION_COOKIE)?.value;if(!token)return reply({message:'Authentication required'},401);
 try{let body:string|undefined;if(request.method==='POST'){body=await request.text();if(Buffer.byteLength(body)>65536)return reply({message:'Invalid input'},400);const b=JSON.parse(body);if(!b||typeof b!=='object'||Array.isArray(b))return reply({message:'Invalid input'},400);}
  const r=await apiFetcher(request.headers)(new URL(path,process.env.API_BASE_URL||'http://127.0.0.1:3001'),{method:request.method,headers:{'Content-Type':'application/json',Authorization:`Bearer ${token}`},body,cache:'no-store',redirect:'error',signal:AbortSignal.timeout(20000)});
  if(r.status===401)store.set(SESSION_COOKIE,'',{...cookieOptions(),maxAge:0});
  const d=await r.json().catch(()=>null);
  if(r.status===402&&d?.restore)return reply({message:'Payment required',restore:d.restore},402);
  if(!r.ok)return reply({message:safe.includes(d?.message)?d.message:r.status===401?'Authentication required':'Restores are unavailable. Please try again.'},r.status);
  if(path.endsWith('/checkout')){const u=safePaymentUrl(d?.checkoutUrl);if(!u)throw new Error();return reply({checkoutUrl:u},200);}
  return reply(d,r.status);
 }catch{return reply({message:'Restores are unavailable. Please try again.'},503);}
}
export {handle as GET,handle as POST};
