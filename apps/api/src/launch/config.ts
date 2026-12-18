// ACL-005 production launch admission. Read only when the runtime is the
// isolated production environment (NODE_ENV=production and APP_ENV=production).
// Staging and the private beta keep using beta/config.ts unchanged.
import {betaConfiguration,mandatoryGates} from '../beta/config';

const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const day=/^\d{4}-\d{2}-\d{2}$/;
const appVersion=/^\d{1,3}\.\d{1,3}\.\d{1,3}$/;

export type LaunchAdmission='OPEN'|'INVITE';
// PUBLIC is the real launch. OWNER_TEST is the pre-launch owner test on
// production: invite-only, at most OWNER_TEST_MAX_ACCOUNTS accounts, no billing,
// and the device and public-launch evidence gates waived (see ownerTestWaivedGates).
export type LaunchPhase='PUBLIC'|'OWNER_TEST';
export const OWNER_TEST_MAX_ACCOUNTS=5;
export type LaunchConfiguration={enabled:boolean;phase:LaunchPhase;environmentId:string;releaseId:string;admission:LaunchAdmission;maxAccounts:number|null;noticeVersion:string;privacyUrl:string;termsUrl:string;minimumVersion:string|undefined};

export function isProductionEnvironment(e:NodeJS.ProcessEnv=process.env){return e.NODE_ENV==='production'&&e.APP_ENV==='production';}

function flag(e:NodeJS.ProcessEnv,key:string){const v=e[key];if(v!==undefined&&v!=='true'&&v!=='false')throw new Error('Invalid launch boolean');return v==='true';}
function noticeUrl(e:NodeJS.ProcessEnv,key:string){const v=e[key];if(!v)throw new Error('Published notice URLs required');const u=new URL(v),web=new URL(e.WEB_ORIGIN??'https://invalid.invalid');if(u.protocol!=='https:'||u.username||u.password||u.search||u.hash||u.origin!==web.origin)throw new Error('Owned notice URLs required');return u.href;}

// Returns null outside production. Throws on any unsafe production setting so
// startup fails closed instead of admitting customers.
export function launchConfiguration(e:NodeJS.ProcessEnv=process.env):LaunchConfiguration|null{
 if(!isProductionEnvironment(e))return null;
 const enabled=flag(e,'LAUNCH_ENABLED');
 if(betaConfiguration(e).enabled)throw new Error('Production cannot run the private beta');
 for(const k of ['OWNER_DEVICE_TEST_ENABLED','OWNER_PAYMENT_TEST_ENABLED','STAFF_OWNER_READ_ONLY_ENABLED'])if(e[k]==='true')throw new Error('Test profiles are not allowed in production');
 if(e.STORAGE_ENVIRONMENT!=='production')throw new Error('Production storage required');
 const environmentId=e.LAUNCH_ENVIRONMENT_ID??'',releaseId=e.LAUNCH_RELEASE_ID??'';
 // Before launch the IDs may already be set so staff can record evidence; they stay optional until enabled.
 if(!enabled)return{enabled:false,phase:'PUBLIC',environmentId:uuid.test(environmentId)?environmentId:'',releaseId:uuid.test(releaseId)?releaseId:'',admission:'OPEN',maxAccounts:null,noticeVersion:'',privacyUrl:'',termsUrl:'',minimumVersion:undefined};
 if(!uuid.test(environmentId)||!uuid.test(releaseId))throw new Error('Bound launch environment and release required');
 const admission=e.LAUNCH_ADMISSION??'OPEN';if(admission!=='OPEN'&&admission!=='INVITE')throw new Error('Invalid launch admission');
 let maxAccounts:number|null=null;if(e.LAUNCH_MAX_ACCOUNTS!==undefined&&e.LAUNCH_MAX_ACCOUNTS!==''){const n=Number(e.LAUNCH_MAX_ACCOUNTS);if(!Number.isSafeInteger(n)||n<1||n>10000000)throw new Error('Invalid launch account cap');maxAccounts=n;}
 const noticeVersion=e.LAUNCH_NOTICE_VERSION??'';if(!day.test(noticeVersion)||!Number.isFinite(Date.parse(noticeVersion)))throw new Error('Published notice version required');
 if(e.BILLING_ENABLED==='true'&&(e.PAYSTACK_ENVIRONMENT!=='LIVE'||!e.PAYSTACK_SECRET_KEY?.startsWith('sk_live_')))throw new Error('Production payments must be LIVE');
 const minimumVersion=e.LAUNCH_MIN_APP_VERSION||undefined;if(minimumVersion&&!appVersion.test(minimumVersion))throw new Error('Invalid app version policy');
 const phase=e.LAUNCH_PHASE??'PUBLIC';if(phase!=='PUBLIC'&&phase!=='OWNER_TEST')throw new Error('Invalid launch phase');
 // The owner test admits only invited emails, a handful of accounts and no payments.
 if(phase==='OWNER_TEST'&&(admission!=='INVITE'||maxAccounts===null||maxAccounts>OWNER_TEST_MAX_ACCOUNTS||e.BILLING_ENABLED==='true'))throw new Error('Owner test requires invite admission, an account cap of at most '+OWNER_TEST_MAX_ACCOUNTS+' and billing off');
 return{enabled,phase,environmentId,releaseId,admission,maxAccounts,noticeVersion,privacyUrl:noticeUrl(e,'LAUNCH_PRIVACY_URL'),termsUrl:noticeUrl(e,'LAUNCH_TERMS_URL'),minimumVersion};
}

export function launchEnabled(e:NodeJS.ProcessEnv=process.env){return launchConfiguration(e)?.enabled===true;}

// True when hosted, gated release rules apply: the staging private beta or the
// enabled production launch.
export function gatedRelease(e:NodeJS.ProcessEnv=process.env){return betaConfiguration(e).enabled||launchEnabled(e);}

// Acceptance evidence binding for whichever gated release is running.
export function releaseBinding(e:NodeJS.ProcessEnv=process.env):{scope:'BETA'|'LAUNCH';environmentId:string|undefined;releaseId:string|undefined}{
 const launch=launchConfiguration(e);if(launch)return{scope:'LAUNCH',environmentId:launch.environmentId||undefined,releaseId:launch.releaseId||undefined};
 const beta=betaConfiguration(e);return{scope:'BETA',environmentId:beta.environmentId,releaseId:beta.releaseId};
}

export const launchOnlyGates=['SUPPORT','DELETION','NDPA'] as const;
export const billingGates=['PAYSTACK','APPROVED_PRICES','BILLING_REVIEW','WEBHOOK','BILLING_WORKER','PAYMENT_SUPPORT'] as const;
// Waived only in the OWNER_TEST phase: the device, distribution and native
// connector checks that the owner test itself produces evidence for, the
// database BACKUP check (owner test admits only the owner's test photos, at
// most 5 accounts), and the public-launch checks. Infrastructure, security,
// storage and audit gates still apply. Every waived gate is required again for
// LAUNCH_PHASE=PUBLIC.
export const ownerTestWaivedGates=['BACKUP','NATIVE_CONNECTOR','IPHONE','DISTRIBUTION','APPLE_DEVICE','PHOTOKIT_RESTORE','LEGAL',...launchOnlyGates] as const;
export function waivedGates(e:NodeJS.ProcessEnv=process.env):readonly string[]{if(e.LAUNCH_PHASE!=='OWNER_TEST')return[];const launch=launchConfiguration(e);return launch?.enabled&&launch.phase==='OWNER_TEST'?ownerTestWaivedGates:[];}
export function launchGates(e:NodeJS.ProcessEnv=process.env){const waived=waivedGates(e);return [...mandatoryGates,'B2','NATIVE_CONNECTOR','IPHONE','DISTRIBUTION',...launchOnlyGates,...(e.BILLING_ENABLED==='true'?billingGates:[])].filter(g=>!waived.includes(g));}
