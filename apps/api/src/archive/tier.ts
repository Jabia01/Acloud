// ACL-007 step 3. Where a protected original currently lives in the hot (B2) bucket.
// storage_version_id is the version that was verified at upload and never changes;
// once the original is removed for an archive plan, only a rehydrated version
// (hot_version_id) can stand in for it.
export function hotVersion(r:Record<string,unknown>):string|null{
 const v=r.original_removed_at?r.hot_version_id:r.storage_version_id;
 return typeof v==='string'&&v&&v!=='null'?v:null;
}
export function isHot(r:Record<string,unknown>){return(r.storage_tier??'HOT')==='HOT'&&!!hotVersion(r);}
export const COLD_STORAGE_MESSAGE='In cold storage';
