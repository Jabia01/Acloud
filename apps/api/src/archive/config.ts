import {createHash} from 'node:crypto';
// ACL-007 archive storage settings. The archive is a second, separate bucket with
// its own credentials; it is never the hot bucket and never public.
export type ArchiveProvider='ovh_cold_archive'|'aws_deep_archive'|'minio';
export type ArchiveConfig={provider:ArchiveProvider;environment:'development'|'test'|'staging'|'production';endpoint:string;region:string;bucket:string;keyId:string;secret:string;storageClass:string|null};
const localHosts=['localhost','127.0.0.1','storage'];
function invalid():never{throw new Error('Invalid archive configuration');}
export function archiveConfig(env:NodeJS.ProcessEnv=process.env):ArchiveConfig|null{
 if(env.ARCHIVE_COPY_ENABLED!=='true')return null;
 const node=env.NODE_ENV??'development',provider=env.ARCHIVE_PROVIDER??'',environment=env.ARCHIVE_ENVIRONMENT??node;
 if(!['ovh_cold_archive','aws_deep_archive','minio'].includes(provider)||!['development','test','staging','production'].includes(environment))invalid();
 if(node==='production'&&(provider==='minio'||environment!==(env.APP_ENV==='staging'?'staging':'production')))invalid();
 if(node!=='production'&&['production','staging'].includes(environment))invalid();
 const region=env.ARCHIVE_REGION??(provider==='minio'?'us-east-1':''),bucket=env.ARCHIVE_BUCKET??'',keyId=env.ARCHIVE_ACCESS_KEY_ID??'',secret=env.ARCHIVE_SECRET_ACCESS_KEY??'';
 let endpoint:string;
 try{
  const u=new URL(env.ARCHIVE_S3_ENDPOINT??'');
  if(u.username||u.password||u.search||u.hash||u.pathname!=='/'||u.port&&provider!=='minio')throw new Error();
  if(!/^[-a-z0-9]+$/.test(region))throw new Error();
  if(provider==='minio'){if(!localHosts.includes(u.hostname)||!['http:','https:'].includes(u.protocol))throw new Error();}
  else if(u.protocol!=='https:')throw new Error();
  else if(provider==='aws_deep_archive'&&u.hostname!==`s3.${region}.amazonaws.com`)throw new Error();
  else if(provider==='ovh_cold_archive'&&!u.hostname.endsWith('.cloud.ovh.net'))throw new Error();
  endpoint=u.origin;
 }catch{invalid();}
 if(!bucket||!keyId||!secret||!/^[-a-z0-9.]{3,63}$/.test(bucket))throw new Error('Archive configuration unavailable');
 // The archive must never share the hot bucket: a mistake there would mix lifecycles.
 if([env.B2_BUCKET_NAME,env.S3_BUCKET].includes(bucket))invalid();
 if(provider!=='minio'&&!['production','staging'].includes(environment)&&(environment!=='test'||env.ALLOW_LIVE_ARCHIVE_TESTS!=='true'||env.EXPECTED_TEST_ARCHIVE_BUCKET!==bucket))throw new Error('Live archive test safeguards required');
 // OVHcloud Cold Archive v2 is the DEEP_ARCHIVE class in the Paris 3-AZ region (eu-west-par);
 // other OVHcloud regions silently map DEEP_ARCHIVE to Infrequent Access, so they are refused.
 const storageClass=env.ARCHIVE_STORAGE_CLASS||(provider==='aws_deep_archive'||provider==='ovh_cold_archive'?'DEEP_ARCHIVE':null);
 if(storageClass&&!/^[A-Z_]{1,32}$/.test(storageClass))invalid();
 if(provider==='aws_deep_archive'&&!['DEEP_ARCHIVE','GLACIER'].includes(storageClass!))invalid();
 if(provider==='ovh_cold_archive'&&(storageClass!=='DEEP_ARCHIVE'||region!=='eu-west-par'||new URL(endpoint).hostname!=='s3.eu-west-par.io.cloud.ovh.net'))invalid();
 return{provider:provider as ArchiveProvider,environment:environment as ArchiveConfig['environment'],endpoint,region,bucket,keyId,secret,storageClass};
}
// Credentials are excluded so keys can rotate without re-copying.
export function archiveBinding(c:Pick<ArchiveConfig,'provider'|'environment'|'endpoint'|'bucket'>){return createHash('sha256').update(JSON.stringify(['archive',c.provider,c.environment,c.endpoint,c.bucket])).digest('hex');}
// Neutral key: no user id, filename or path. The asset id is already random.
export function archiveObjectKey(assetId:string){if(!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(assetId))throw new Error('Invalid asset');return`archive/${createHash('sha256').update(assetId).digest('hex').slice(0,8)}/${assetId}`;}
