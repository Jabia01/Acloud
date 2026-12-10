import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHmac,randomBytes} from 'node:crypto';
import {CLIENT_IP_HEADER,apiFetcher,clientIpHeaders,requestClientIp} from '../lib/client-ip';

const secret=randomBytes(32).toString('hex');
const headers=(values:Record<string,string>)=>new Headers(values);

test('uses the platform-provided client address only when it is a valid IP',()=>{
  assert.equal(requestClientIp(headers({'x-real-ip':'203.0.113.7'})),'203.0.113.7');
  assert.equal(requestClientIp(headers({'x-forwarded-for':'198.51.100.9, 10.0.0.1'})),'198.51.100.9');
  assert.equal(requestClientIp(headers({'x-forwarded-for':'not-an-ip'})),null);
  assert.equal(requestClientIp(headers({})),null);
});

test('signs the address with the shared secret and omits it without one',()=>{
  const now=1_800_000_000_000,value=clientIpHeaders(headers({'x-real-ip':'203.0.113.7'}),{CLIENT_IP_FORWARD_SECRET:secret},now)[CLIENT_IP_HEADER]!;
  const [ip,timestamp,signature]=value.split(';');
  assert.equal(ip,'203.0.113.7');assert.equal(timestamp,'1800000000');
  assert.equal(signature,createHmac('sha256',secret).update('203.0.113.7\n1800000000').digest('hex'));
  assert.deepEqual(clientIpHeaders(headers({'x-real-ip':'203.0.113.7'}),{}),{});
  assert.deepEqual(clientIpHeaders(headers({'x-real-ip':'203.0.113.7'}),{CLIENT_IP_FORWARD_SECRET:'short'}),{});
});

test('sends the signed address to the API origin and never to storage',async()=>{
  const saved=process.env.CLIENT_IP_FORWARD_SECRET;process.env.CLIENT_IP_FORWARD_SECRET=secret;
  try{
    const seen:Record<string,string|null>={};
    const transport=(async(input:RequestInfo|URL,init?:RequestInit)=>{seen[new URL(String(input)).origin]=new Headers(init?.headers).get(CLIENT_IP_HEADER);return new Response('{}');}) as typeof fetch;
    const call=apiFetcher(headers({'x-real-ip':'203.0.113.7'}),'https://api.generated.test',transport);
    await call(new URL('/me','https://api.generated.test'),{headers:{Authorization:'Bearer generated'}});
    await call('https://storage.generated.test/object');
    assert.match(seen['https://api.generated.test']!,/^203\.0\.113\.7;\d+;[a-f0-9]{64}$/);
    assert.equal(seen['https://storage.generated.test'],null);
  }finally{if(saved===undefined)delete process.env.CLIENT_IP_FORWARD_SECRET;else process.env.CLIENT_IP_FORWARD_SECRET=saved;}
});
