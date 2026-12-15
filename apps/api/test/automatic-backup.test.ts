import {test} from 'node:test';import assert from 'node:assert/strict';
import {automaticPolicy,automaticConfigured,AUTOMATIC_LIMITS} from '../src/automatic-backup/policy';

const open={configured:true,switchBlocked:false,uploadsOpen:true,quota:{remainingBytes:1024}};

test('automatic backup is available only when every server condition holds',()=>{const p=automaticPolicy(open);assert.equal(p.enabled,true);assert.equal(p.reason,'AVAILABLE');assert.equal(p.maxItemsPerPass,AUTOMATIC_LIMITS.maxItemsPerPass);assert.equal(p.maxPreparedBytes,2*1024*1024*1024);assert.equal(p.minimumBatteryPercent,20);});
for(const [name,patch,reason] of [
 ['not configured',{configured:false},'DISABLED'],
 ['switch blocked',{switchBlocked:true},'PAUSED'],
 ['switch row missing',{switchBlocked:undefined},'PAUSED'],
 ['uploads paused',{uploadsOpen:false},'UPLOADS_PAUSED'],
 ['entitlement unreadable',{quota:undefined},'QUOTA_UNKNOWN'],
 ['plan full',{quota:{remainingBytes:0}},'QUOTA_FULL'],
 ['negative remaining',{quota:{remainingBytes:-5}},'QUOTA_FULL'],
] as const)test('automatic backup fails closed: '+name,()=>{const p=automaticPolicy({...open,...patch} as any);assert.equal(p.enabled,false);assert.equal(p.reason,reason);});
test('kill switch wins over every other condition',()=>assert.equal(automaticPolicy({...open,switchBlocked:true}).reason,'PAUSED'));
test('environment flag parses strictly',()=>{assert.equal(automaticConfigured({} as NodeJS.ProcessEnv),false);assert.equal(automaticConfigured({AUTOMATIC_BACKUP_ENABLED:'false'} as NodeJS.ProcessEnv),false);assert.equal(automaticConfigured({AUTOMATIC_BACKUP_ENABLED:'true'} as NodeJS.ProcessEnv),true);assert.throws(()=>automaticConfigured({AUTOMATIC_BACKUP_ENABLED:'yes'} as NodeJS.ProcessEnv));});
