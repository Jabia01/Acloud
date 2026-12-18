import {senderAddress} from '../auth/mail';
import {email} from '../auth/input';
import {AlertSink,PendingAlertSink,type Alert} from './observability';
import {alertSummary} from './projections';

// Ops alerts by email through the existing Resend account. The body carries only
// the alert code, severity, environment, time and the reviewed numeric summary:
// never customer identities, object keys or media details.
export function alertEmailText(event:Alert,environment:string,now=new Date()){
 const summary=Object.entries(alertSummary(event.summary)).map(([k,v])=>`${k}: ${v}`).join('\n')||'No additional counts.';
 return `Acloud ${environment} alert\n\nCode: ${event.code}\nSeverity: ${event.severity}\nTime (UTC): ${now.toISOString()}\nAlert ID: ${event.id}\n\n${summary}\n\nReview the staff console and logs for details.`;
}

export class ResendAlertSink extends AlertSink{
 constructor(private readonly to:string,private readonly e:NodeJS.ProcessEnv=process.env,private readonly transport:typeof fetch=fetch){super();}
 async send(event:Alert){
  const key=this.e.RESEND_API_KEY,from=senderAddress(this.e.SMTP_FROM),environment=this.e.APP_ENV??this.e.NODE_ENV??'development';
  if(!key||!/^re_[A-Za-z0-9_-]+$/.test(key)||!from)throw new Error('Alert email unavailable');
  if(!/^[A-Z][A-Z0-9_]{0,63}$/.test(event.code)||!['WARNING','CRITICAL'].includes(event.severity))throw new Error('Invalid alert');
  try{
   const response=await this.transport('https://api.resend.com/emails',{method:'POST',redirect:'error',signal:AbortSignal.timeout(7000),headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'},body:JSON.stringify({from:'Acloud Alerts <'+from+'>',to:[this.to],subject:`[Acloud ${environment}] ${event.severity}: ${event.code}`,text:alertEmailText(event,environment)})});
   if(!response.ok)throw new Error();
   const result:unknown=await response.json();
   if(!result||typeof result!=='object'||!('id' in result)||typeof result.id!=='string'||!result.id)throw new Error();
  }catch{throw new Error('Alert delivery unavailable');}
 }
}

// ALERT_EMAIL_TO selects email delivery. Without it alerts stay stored, undelivered.
export function alertSinkFromEnvironment(e:NodeJS.ProcessEnv=process.env):AlertSink{
 const to=e.ALERT_EMAIL_TO;
 if(to===undefined||to==='')return new PendingAlertSink();
 if(e.EMAIL_PROVIDER!=='resend')throw new Error('Alert email requires EMAIL_PROVIDER=resend');
 return new ResendAlertSink(email(to).display,e);
}
