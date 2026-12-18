import {test} from 'node:test';import assert from 'node:assert/strict';import {randomUUID} from 'node:crypto';
import {launchConfiguration,gatedRelease,releaseBinding,launchGates} from '../src/launch/config';

const env=(extra:Record<string,string|undefined>={})=>({NODE_ENV:'production',APP_ENV:'production',STORAGE_ENVIRONMENT:'production',WEB_ORIGIN:'https://acloud.generated.test',BETA_ENABLED:'false',...extra}) as NodeJS.ProcessEnv;
const open=(extra:Record<string,string|undefined>={})=>env({LAUNCH_ENABLED:'true',LAUNCH_ENVIRONMENT_ID:randomUUID(),LAUNCH_RELEASE_ID:randomUUID(),LAUNCH_NOTICE_VERSION:'2027-01-15',LAUNCH_PRIVACY_URL:'https://acloud.generated.test/privacy',LAUNCH_TERMS_URL:'https://acloud.generated.test/terms',...extra});

test('launch configuration is ignored outside production',()=>{for(const APP_ENV of ['staging','test','development'])assert.equal(launchConfiguration(env({APP_ENV})),null);assert.equal(launchConfiguration({NODE_ENV:'test',APP_ENV:'production'} as NodeJS.ProcessEnv),null);});
test('production defaults to closed',()=>{const c=launchConfiguration(env())!;assert.equal(c.enabled,false);assert.equal(gatedRelease(env()),false);});
test('open launch parses with no account cap',()=>{const c=launchConfiguration(open())!;assert.equal(c.enabled,true);assert.equal(c.admission,'OPEN');assert.equal(c.maxAccounts,null);assert.equal(gatedRelease(open()),true);});
test('optional cap and invite mode parse',()=>{const c=launchConfiguration(open({LAUNCH_MAX_ACCOUNTS:'250',LAUNCH_ADMISSION:'INVITE'}))!;assert.equal(c.maxAccounts,250);assert.equal(c.admission,'INVITE');});
for(const [name,extra] of [
 ['missing environment id',{LAUNCH_ENVIRONMENT_ID:''}],['bad release id',{LAUNCH_RELEASE_ID:'not-a-uuid'}],['bad notice version',{LAUNCH_NOTICE_VERSION:'v1'}],
 ['missing privacy url',{LAUNCH_PRIVACY_URL:undefined}],['foreign terms url',{LAUNCH_TERMS_URL:'https://elsewhere.generated.test/terms'}],['http notice url',{LAUNCH_PRIVACY_URL:'http://acloud.generated.test/privacy'}],
 ['unknown admission',{LAUNCH_ADMISSION:'WAITLIST'}],['zero cap',{LAUNCH_MAX_ACCOUNTS:'0'}],['bad boolean',{LAUNCH_ENABLED:'yes'}],
 ['staging storage',{STORAGE_ENVIRONMENT:'staging'}],['test billing key',{BILLING_ENABLED:'true',PAYSTACK_ENVIRONMENT:'TEST',PAYSTACK_SECRET_KEY:'sk_test_generated'}],
 ['owner payment test profile',{OWNER_PAYMENT_TEST_ENABLED:'true'}],['owner device test profile',{OWNER_DEVICE_TEST_ENABLED:'true'}],['bad app version',{LAUNCH_MIN_APP_VERSION:'1.0'}],
] as const)test('unsafe production launch refused: '+name,()=>assert.throws(()=>launchConfiguration(open(extra as Record<string,string|undefined>))));
test('private beta cannot run in production',()=>assert.throws(()=>launchConfiguration(open({BETA_ENABLED:'true'}))));
test('LIVE billing accepted',()=>assert.ok(launchConfiguration(open({BILLING_ENABLED:'true',PAYSTACK_ENVIRONMENT:'LIVE',PAYSTACK_SECRET_KEY:'sk_live_generated'}))));
test('evidence binding is scoped to the running release',()=>{const e=open();assert.deepEqual(releaseBinding(e),{scope:'LAUNCH',environmentId:e.LAUNCH_ENVIRONMENT_ID,releaseId:e.LAUNCH_RELEASE_ID});const id=randomUUID(),rel=randomUUID();assert.equal(releaseBinding({NODE_ENV:'test',APP_ENV:'test',BETA_ENVIRONMENT_ID:id,BETA_RELEASE_ID:rel} as NodeJS.ProcessEnv).scope,'BETA');});
test('launch gates include support, deletion and NDPA, and billing only when enabled',()=>{const g=launchGates(open());for(const n of ['SUPPORT','DELETION','NDPA','LEGAL','IPHONE','BACKUP','ALERTS'])assert.ok(g.includes(n));assert.ok(!g.includes('PAYSTACK'));assert.ok(launchGates(open({BILLING_ENABLED:'true'})).includes('PAYSTACK'));});
const ownerTest=(extra:Record<string,string|undefined>={})=>open({LAUNCH_PHASE:'OWNER_TEST',LAUNCH_ADMISSION:'INVITE',LAUNCH_MAX_ACCOUNTS:'2',...extra});
test('owner test phase parses and waives only device, backup, connector and public-launch gates',()=>{const c=launchConfiguration(ownerTest())!;assert.equal(c.phase,'OWNER_TEST');const g=launchGates(ownerTest());for(const n of ['BACKUP','NATIVE_CONNECTOR','IPHONE','DISTRIBUTION','LEGAL','SUPPORT','DELETION','NDPA'])assert.ok(!g.includes(n),n);for(const n of ['INFRASTRUCTURE','HOSTED_API','HOSTED_DB','EMAIL','WORKERS','ALERTS','AUDIT','STAFF_MFA','SECURITY_REVIEW','B2'])assert.ok(g.includes(n),n);for(const n of ['BACKUP','NATIVE_CONNECTOR'])assert.ok(launchGates(ownerTest({LAUNCH_PHASE:'PUBLIC'})).includes(n),n);});
test('public launch is the default phase and keeps every gate',()=>{assert.equal(launchConfiguration(open())!.phase,'PUBLIC');const g=launchGates(open({LAUNCH_PHASE:'PUBLIC'}));for(const n of ['IPHONE','DISTRIBUTION','LEGAL','SUPPORT','DELETION','NDPA'])assert.ok(g.includes(n),n);});
for(const [name,extra] of [
 ['open admission',{LAUNCH_ADMISSION:'OPEN'}],['no account cap',{LAUNCH_MAX_ACCOUNTS:''}],['cap above five',{LAUNCH_MAX_ACCOUNTS:'6'}],
 ['billing on',{BILLING_ENABLED:'true',PAYSTACK_ENVIRONMENT:'LIVE',PAYSTACK_SECRET_KEY:'sk_live_generated'}],['unknown phase',{LAUNCH_PHASE:'SOFT'}],
] as const)test('owner test refused: '+name,()=>assert.throws(()=>launchConfiguration(ownerTest(extra as Record<string,string|undefined>))));
test('a closed launch waives nothing',()=>{const g=launchGates(env({LAUNCH_PHASE:'OWNER_TEST'}));assert.ok(g.includes('IPHONE'));});
