// ACL-007 restores on the website. Paths are allowlisted; the API decides everything else.
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
export type RestoreItem={assetId:string;state:string;sizeBytes:number};
export type Restore={id:string;kind:'STANDARD'|'LOST_PHONE';state:string;itemCount:number;totalBytes:number;allowanceBytes:number;paidBytes:number;amountMinor:number;currency:string;quoteExpiresAt:string;readyAt:string|null;expiresAt:string|null;readyWithinHours:number;items?:RestoreItem[]};
export type ArchivedFile={assetId:string;mediaType:string;protectedAt:string|null;sizeBytes:number};
export const MAX_RESTORE_ITEMS=1000;
export function restoreRoute(method:string,segments:string[],search:string){
 const q=new URLSearchParams(search),[a,b,c]=segments;
 if(method==='GET'){
  if(segments.length===1&&a==='list'&&!search)return '/restores';
  if(segments.length===1&&a==='archived'){if([...q.keys()].some(k=>k!=='cursor')||q.getAll('cursor').length>1)return null;const cursor=q.get('cursor');if(cursor!==null&&!uuid.test(cursor))return null;return '/restores/archived'+(cursor?`?cursor=${cursor}`:'');}
  if(segments.length===1&&uuid.test(a!)&&!search)return `/restores/${a}`;
  return null;
 }
 if(method==='POST'&&!search){
  if(segments.length===1&&a==='quote')return '/restores/quote';
  if(segments.length===2&&uuid.test(a!)&&['confirm','checkout'].includes(b!))return `/restores/${a}/${b}`;
  if(segments.length===3&&uuid.test(a!)&&b==='payment'&&c==='verify')return `/restores/${a}/payment/verify`;
 }
 return null;
}
export function restoreDownloadPath(requestId:string,assetId:string){if(!uuid.test(requestId)||!uuid.test(assetId))throw Error('Item unavailable.');return `/api/media-download/restores/${requestId}/items/${assetId}`;}
export function quoteBody(assetIds:string[],lostPhone=false){const ids=[...new Set(assetIds)].filter(id=>uuid.test(id));if(!ids.length||ids.length>MAX_RESTORE_ITEMS)throw Error('Choose between 1 and 1000 files.');return{assetIds:ids,...(lostPhone?{kind:'LOST_PHONE'}:{})};}
export const restoreStateLabel:Record<string,string>={QUOTED:'Quote ready',PAYMENT_REQUIRED:'Waiting for payment',RESTORING:'Restoring, ready within 48 hours',READY:'Ready to download',EXPIRED:'Expired',CANCELLED:'Cancelled',FAILED:'Could not restore'};
export function gb(bytes:number){return bytes>=1e9?`${(bytes/1e9).toFixed(bytes>=1e10?0:1)} GB`:bytes>=1e6?`${(bytes/1e6).toFixed(1)} MB`:`${Math.max(0,Math.round(bytes/1e3))} KB`;}
