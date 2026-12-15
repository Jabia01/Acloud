// ACL-006 automatic backup policy. The server only tells devices whether they
// may queue new items on their own; every upload still goes through the normal
// upload admission, quota and verification path, so this answer never grants
// storage, entitlement or protection.

export const AUTOMATIC_LIMITS={maxItemsPerPass:200,maxPreparedBytes:2*1024*1024*1024,minimumBatteryPercent:20} as const;

export type AutomaticReason='AVAILABLE'|'DISABLED'|'PAUSED'|'UPLOADS_PAUSED'|'QUOTA_UNKNOWN'|'QUOTA_FULL';
export type AutomaticPolicy={enabled:boolean;reason:AutomaticReason;maxItemsPerPass:number;maxPreparedBytes:number;minimumBatteryPercent:number};
export type AutomaticInputs={configured:boolean;switchBlocked:boolean|undefined;uploadsOpen:boolean;quota:{remainingBytes:number}|undefined};

export function automaticConfigured(e:NodeJS.ProcessEnv=process.env){
 const v=e.AUTOMATIC_BACKUP_ENABLED;
 if(v!==undefined&&v!==''&&v!=='true'&&v!=='false')throw new Error('Invalid AUTOMATIC_BACKUP_ENABLED');
 return v==='true';
}

// Fails closed: a missing switch row, a missing entitlement or any paused
// upload switch means devices must not queue anything automatically.
export function automaticPolicy(i:AutomaticInputs):AutomaticPolicy{
 const answer=(reason:AutomaticReason)=>({enabled:reason==='AVAILABLE',reason,...AUTOMATIC_LIMITS});
 if(!i.configured)return answer('DISABLED');
 if(i.switchBlocked!==false)return answer('PAUSED');
 if(!i.uploadsOpen)return answer('UPLOADS_PAUSED');
 if(!i.quota)return answer('QUOTA_UNKNOWN');
 if(!(i.quota.remainingBytes>0))return answer('QUOTA_FULL');
 return answer('AVAILABLE');
}
