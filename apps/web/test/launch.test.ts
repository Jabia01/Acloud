import {test} from 'node:test';import assert from 'node:assert/strict';import {launchSignup} from '../lib/launch';
test('sign-up stays hidden unless production launch is on with a notice version',()=>{
 assert.deepEqual(launchSignup({APP_ENV:'production',LAUNCH_ENABLED:'true',LAUNCH_NOTICE_VERSION:'2027-01-15'}),{open:true,noticeVersion:'2027-01-15'});
 for(const e of [{APP_ENV:'staging',LAUNCH_ENABLED:'true',LAUNCH_NOTICE_VERSION:'2027-01-15'},{APP_ENV:'production',LAUNCH_ENABLED:'false',LAUNCH_NOTICE_VERSION:'2027-01-15'},{APP_ENV:'production',LAUNCH_ENABLED:'true'},{APP_ENV:'production',LAUNCH_ENABLED:'true',LAUNCH_NOTICE_VERSION:'v1'}])assert.deepEqual(launchSignup(e),{open:false});
});
