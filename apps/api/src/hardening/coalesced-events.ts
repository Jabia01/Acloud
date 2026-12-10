import {randomUUID} from 'node:crypto';

type Queryable={query(sql:string,params?:unknown[]):Promise<unknown>};

/** Security codes whose exact counts live in metric_events; operational_security_events only keeps a sampled marker row. */
export const COALESCED_SECURITY_CODES=['CUSTOMER_LOGIN_FAILED','CUSTOMER_RATE_LIMIT'] as const;

/**
 * Turns per-request events from unauthenticated traffic into a bounded number of rows:
 * counts are summed in memory and written as one metric_events row per code per flush, and
 * the immutable security log receives at most one marker row per code per interval.
 */
export class EventCoalescer{
 private counts=new Map<string,number>();private marked=new Map<string,number>();private timer?:ReturnType<typeof setTimeout>;
 constructor(private readonly db:Queryable,private readonly flushMs=10_000,private readonly markerMs=60_000){}
 count(code:string,n=1){this.counts.set(code,(this.counts.get(code)??0)+n);if(!this.timer){this.timer=setTimeout(()=>{this.timer=undefined;void this.flush();},this.flushMs);this.timer.unref?.();}}
 security(code:(typeof COALESCED_SECURITY_CODES)[number]){this.count(code);const now=Date.now(),last=this.marked.get(code);if(last!==undefined&&now-last<this.markerMs)return;this.marked.set(code,now);void this.db.query('INSERT INTO operational_security_events(id,code) VALUES($1,$2)',[randomUUID(),code]).catch(()=>{});}
 async flush(){if(this.timer){clearTimeout(this.timer);this.timer=undefined;}const entries=[...this.counts];this.counts.clear();for(const[code,n]of entries)await this.db.query('INSERT INTO metric_events(id,code,value) VALUES($1,$2,$3)',[randomUUID(),code,n]).catch(()=>{});}
}
const shared=new WeakMap<object,EventCoalescer>();
export function coalescer(db:Queryable){let c=shared.get(db);if(!c){c=new EventCoalescer(db);shared.set(db,c);}return c;}
