import {createHmac,timingSafeEqual} from 'node:crypto';
import {isIP} from 'node:net';

// The web app calls the API server-to-server, so the API's socket peer is the
// web host, not the customer. The web app forwards the customer's address in
// this header, signed with a secret shared only by the two servers.
export const CLIENT_IP_HEADER='x-acloud-client-ip';
const MAX_SKEW_SECONDS=60;

export function clientIpSecret(e:NodeJS.ProcessEnv=process.env){
 const value=e.CLIENT_IP_FORWARD_SECRET;
 if(value===undefined||value==='')return null;
 if(value.length<32||/placeholder|change_me|example|local_dev|test_secret/i.test(value))throw new Error('Unsafe client IP forwarding secret');
 return value;
}

// 'false' keeps the socket address. A small hop count trusts exactly that many
// reverse proxies in front of the API (for example Railway's edge). 'true'
// would trust any client-supplied X-Forwarded-For and is refused.
export function trustProxySetting(e:NodeJS.ProcessEnv=process.env):false|number{
 const value=e.TRUST_PROXY??'false';
 if(value==='false')return false;
 if(/^[1-3]$/.test(value))return Number(value);
 throw new Error('Invalid TRUST_PROXY: use false or a hop count from 1 to 3');
}

export function signClientIp(ip:string,secret:string,now=Date.now()){
 const timestamp=String(Math.floor(now/1000));
 const signature=createHmac('sha256',secret).update(`${ip}\n${timestamp}`).digest('hex');
 return `${ip};${timestamp};${signature}`;
}

export function verifiedForwardedIp(value:unknown,secret:string|null,now=Date.now()):string|null{
 if(!secret||typeof value!=='string'||value.length>200)return null;
 const parts=value.split(';');if(parts.length!==3)return null;
 const [ip,timestamp,signature]=parts as [string,string,string];
 if(!isIP(ip)||!/^\d{1,12}$/.test(timestamp)||!/^[a-f0-9]{64}$/.test(signature))return null;
 if(Math.abs(Math.floor(now/1000)-Number(timestamp))>MAX_SKEW_SECONDS)return null;
 const expected=createHmac('sha256',secret).update(`${ip}\n${timestamp}`).digest();
 return timingSafeEqual(expected,Buffer.from(signature,'hex'))?ip:null;
}

type RequestLike={ip?:string;headers?:Record<string,unknown>};
// The address used for per-IP rate limits. An unsigned or invalid forwarded
// header is ignored, so clients cannot choose their own bucket.
export function clientIp(request:RequestLike,e:NodeJS.ProcessEnv=process.env){
 const forwarded=verifiedForwardedIp(request.headers?.[CLIENT_IP_HEADER],clientIpSecret(e));
 return forwarded??request.ip??'unknown';
}
