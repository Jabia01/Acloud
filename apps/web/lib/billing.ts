import {approvedStoragePrices} from './approved-prices';
export type BillingStatus={provider:'PAYSTACK';environment:'TEST'|'LIVE';checkoutEnabled:boolean;message:string};
export type Plan={code:string;displayName:string;quotaBytes:string;storageTier?:'REGULAR'|'ARCHIVE';restoreAllowanceBytes?:string;comingSoon?:boolean;displayPrices?:{interval:string;currency:string;amountMinor:number}[];prices:{interval:string;currency:string;amountMinor:number;environment:string}[]};
export function decimalBytes(n:number|string){const value=Number(n);return value>=1e12?`${value/1e12} TB`:value>=1e9?`${value/1e9} GB`:`${value.toLocaleString()} B`;}
export function billingRoute(method:string,segments:string[],search:string){const path=segments.join('/'),q=new URLSearchParams(search);if(method==='GET'&&['plans','status','subscription','history'].includes(path)){if(path!=='history'&&q.size||[...q.keys()].some(k=>!['limit','cursor'].includes(k)||q.getAll(k).length!==1))return null;return `/billing/${path}${q.size?`?${q}`:''}`;}if(method==='POST'&&!search&&['checkout','cancel','plan-change','plan-change/undo'].includes(path))return `/billing/${path}`;return null;}
export function safePaymentUrl(value:unknown){if(typeof value!=='string')return null;try{const u=new URL(value);return u.protocol==='https:'&&u.hostname==='checkout.paystack.com'&&!u.port&&!u.username&&!u.password?u.href:null;}catch{return null;}}
export function money(amount:number|string,currency:string){const raw=String(amount),match=/^(\d+)(?:\.(\d+))?$/.exec(raw);if(!match)return 'Unavailable';let minor=BigInt(match[1]!);if(match[2]&&Number(match[2][0])>=5)minor++;const whole=new Intl.NumberFormat('en-NG',{maximumFractionDigits:0}).format(minor/100n),fraction=(minor%100n).toString().padStart(2,'0');return new Intl.NumberFormat('en-NG',{style:'currency',currency}).formatToParts(0).map(p=>p.type==='integer'?whole:p.type==='fraction'?fraction:p.value).join('');}

const tierOrder=(p:Plan)=>p.storageTier==='ARCHIVE'?1:0;
export const isArchivePlan=(p?:Plan)=>p?.storageTier==='ARCHIVE';
// Approved display catalogue does not create server prices or entitlements.
export function displayPlans(plans:Plan[]):Plan[]{
 const known=approvedStoragePrices.map(p=>{
  const server=plans.find(value=>value.code===p.code);
  return {...(server||{code:p.code,displayName:p.displayName,quotaBytes:p.quotaBytes,comingSoon:p.code!=='FREE_5',prices:[]}),storageTier:p.storageTier,displayPrices:[{interval:'MONTHLY',currency:'NGN',amountMinor:p.monthly*100},{interval:'ANNUAL',currency:'NGN',amountMinor:p.annual*100}]};
 });
 return [...known,...plans.filter(p=>!approvedStoragePrices.some(a=>a.code===p.code))].sort((a,b)=>tierOrder(a)-tierOrder(b)||Number(a.quotaBytes)-Number(b.quotaBytes));
}
export function planPrice(plan:Plan,interval:string){
 const configured=plan.prices.filter(p=>p.interval===interval),price=configured.length===1?configured[0]:undefined;
 const display=plan.displayPrices?.find(p=>p.interval===interval)||price;
 return{display,configured:price,canCheckout:!!price&&!!display&&price.amountMinor===display.amountMinor&&price.currency===display.currency&&!plan.comingSoon};
}
