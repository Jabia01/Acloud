// Supervisor restarts bounded children; PostgreSQL owns schedules and lease fencing.
// Each child claims up to 20 jobs (verification/reset emails are worker jobs, so a
// slow loop delays sign-up). After a clean run the supervisor pings an optional
// outside dead-man monitor (WORKER_HEARTBEAT_URL) so a stalled worker raises an alert
// even when the in-app alert job cannot run.
import {spawn} from 'node:child_process';
import {pathToFileURL} from 'node:url';
export function heartbeatUrl(value=process.env.WORKER_HEARTBEAT_URL){
 if(!value)return undefined;
 const u=new URL(value);if(u.protocol!=='https:'||u.username||u.password||u.hostname==='localhost')throw new Error('WORKER_HEARTBEAT_URL must be an https URL');
 return u.href;
}
export async function ping(url,fetchImpl=fetch){if(!url)return false;try{const r=await fetchImpl(url,{method:'GET',signal:AbortSignal.timeout(10000)});return r.ok;}catch{return false;}}
export async function supervise({signal,spawnWorker=()=>spawn(process.execPath,['scripts/run-durable-worker.mjs','--apply','--max','20'],{env:process.env,stdio:'inherit'}),delay=5000,url=heartbeatUrl(),fetchImpl=fetch}){
 while(!signal.aborted){
  const code=await new Promise(resolve=>{const child=spawnWorker();const stop=()=>child.kill('SIGTERM');const finish=c=>{signal.removeEventListener('abort',stop);resolve(c);};signal.addEventListener('abort',stop,{once:true});child.once('error',()=>finish(1));child.once('exit',c=>finish(c));if(signal.aborted)stop();});
  if(code===0&&!signal.aborted)await ping(url,fetchImpl);
  if(!signal.aborted)await new Promise(resolve=>{const finish=()=>{clearTimeout(timer);signal.removeEventListener('abort',finish);resolve();};const timer=setTimeout(finish,delay);signal.addEventListener('abort',finish,{once:true});if(signal.aborted)finish();});
 }
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){const controller=new AbortController();const stop=()=>controller.abort();process.once('SIGTERM',stop);process.once('SIGINT',stop);await supervise({signal:controller.signal});}
