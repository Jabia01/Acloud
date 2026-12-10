import {createHmac} from 'node:crypto';
import {isIP} from 'node:net';

// The API sees every browser request as coming from this server. Forward the
// customer's address so per-IP rate limits apply per customer. The header is
// signed with a secret shared only with the API, which ignores unsigned values.
export const CLIENT_IP_HEADER='X-Acloud-Client-IP';

type HeaderSource={get(name:string):string|null};

// Vercel sets x-real-ip and x-forwarded-for from the connecting client and
// overwrites client-supplied values; only the first forwarded entry is used.
export function requestClientIp(headers:HeaderSource):string|null{
 const candidate=headers.get('x-real-ip')?.trim()||headers.get('x-forwarded-for')?.split(',')[0]?.trim()||'';
 return isIP(candidate)?candidate:null;
}

export function clientIpHeaders(headers:HeaderSource,e:Record<string,string|undefined>=process.env,now=Date.now()):Record<string,string>{
 const secret=e.CLIENT_IP_FORWARD_SECRET,ip=requestClientIp(headers);
 if(!secret||secret.length<32||!ip)return {};
 const timestamp=String(Math.floor(now/1000));
 const signature=createHmac('sha256',secret).update(`${ip}\n${timestamp}`).digest('hex');
 return {[CLIENT_IP_HEADER]:`${ip};${timestamp};${signature}`};
}

// A fetch that adds the signed header only for calls to the API origin, never
// to storage or any other host.
export function apiFetcher(headers:HeaderSource,apiBase=process.env.API_BASE_URL||'http://127.0.0.1:3001',transport:typeof fetch=fetch):typeof fetch{
 const apiOrigin=new URL(apiBase).origin,extra=clientIpHeaders(headers);
 return (input,init)=>{
  const target=new URL(input instanceof Request?input.url:String(input));
  if(target.origin!==apiOrigin||!Object.keys(extra).length)return transport(input,init);
  const merged=new Headers(init?.headers);for(const [k,v] of Object.entries(extra))merged.set(k,v);
  return transport(input,{...init,headers:merged});
 };
}
