import {createHash} from 'node:crypto';

// A manifest resource keeps one upload session per attempt. The first attempt uses the
// resource ID as its idempotency key (existing data); later attempts use keys derived
// from it, so concurrent retries of the same attempt still converge on one session.
export const maximumUploadAttempts=20;
export function uploadAttemptKey(resourceId:string,attempt:number){
 if(!Number.isSafeInteger(attempt)||attempt<0||attempt>=maximumUploadAttempts)throw new Error('Invalid upload attempt');
 if(attempt===0)return resourceId;
 const h=createHash('sha256').update(`media-manifest-resource-upload:${resourceId.toLowerCase()}:${attempt}`).digest('hex');
 return `${h.slice(0,8)}-${h.slice(8,12)}-4${h.slice(13,16)}-${(8+(parseInt(h[16]!,16)&3)).toString(16)}${h.slice(17,20)}-${h.slice(20,32)}`;
}
// Verification results that cannot change on retry: the completed multipart object is
// immutable, so only a new upload (new object) can succeed.
const permanentVerificationFailures=['SIZE_MISMATCH','CHECKSUM_MISMATCH','OBJECT_MISSING','IMMUTABILITY_UNAVAILABLE'];
export type AttemptSession={status:string;last_error_code:string|null;transfer_mode:string|null;completed_version_id:string|null;lapsed:boolean|null;leased:boolean|null};
// USE: continue this attempt. SKIP: the attempt is over and holds nothing. RETIRE: the
// attempt can never succeed and still holds a quota reservation, so cancel it first.
export function attemptDecision(s:AttemptSession|undefined):'USE'|'SKIP'|'RETIRE'{
 if(!s||s.status==='PROTECTED'||s.leased)return 'USE';
 if(['EXPIRED','CANCELLED'].includes(s.status)||s.lapsed)return 'SKIP';
 if(s.status==='FAILED'&&s.transfer_mode==='multipart'&&s.completed_version_id&&permanentVerificationFailures.includes(s.last_error_code??''))return 'RETIRE';
 return 'USE';
}
