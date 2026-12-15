// App Store submission checks for the iOS app that can run without Xcode.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile,readdir,access} from 'node:fs/promises';
import {join} from 'node:path';
import {validateRelease} from '../beta-release-preflight.mjs';

const ios=new URL('../../apps/ios/',import.meta.url);
const read=path=>readFile(new URL(path,ios),'utf8');

const production={BETA_ENVIRONMENT:'production',BETA_BUNDLE_IDENTIFIER:'com.useacloud.app',BETA_DEVELOPMENT_TEAM:'ABCDEFGHIJ',BETA_API_BASE_URL:'https://api.example.test',BETA_STORAGE_ORIGIN:'https://s3.test.backblazeb2.com',BETA_WEB_BASE_URL:'https://www.example.test'};

test('Production release needs a website origin, no fingerprint and no staging hosts',()=>{
 assert.doesNotThrow(()=>validateRelease(production));
 for(const patch of [{BETA_WEB_BASE_URL:''},{BETA_WEB_BASE_URL:'http://www.example.test'},{BETA_DEPLOYMENT_FINGERPRINT:'a'.repeat(64)},{BETA_API_BASE_URL:'https://api-staging.example.test'},{BETA_WEB_BASE_URL:'https://staging.example.test'},{BETA_ENVIRONMENT:''},{BETA_ENVIRONMENT:'development'}])
  assert.throws(()=>validateRelease({...production,...patch}),JSON.stringify(patch));
});

test('Release Info.plist declares export compliance, orientations and a branded launch screen',async()=>{
 const plist=await read('Configuration/Info-Beta.plist');
 assert.match(plist,/<key>ITSAppUsesNonExemptEncryption<\/key>\s*<false\/>/);
 assert.match(plist,/<key>UIColorName<\/key>\s*<string>LaunchBackground<\/string>/);
 assert.match(plist,/<key>UIImageName<\/key>\s*<string>LaunchLogo<\/string>/);
 // iPad apps that allow multitasking must declare all four orientations.
 const ipad=plist.match(/<key>UISupportedInterfaceOrientations~ipad<\/key>\s*<array>([\s\S]*?)<\/array>/);
 assert.ok(ipad);
 for(const o of ['Portrait','PortraitUpsideDown','LandscapeLeft','LandscapeRight'])assert.ok(ipad[1].includes('<string>UIInterfaceOrientation'+o+'</string>'),o);
 // Permission prompts are shown to every customer and must not describe a beta.
 for(const key of ['NSPhotoLibraryUsageDescription','NSPhotoLibraryAddUsageDescription']){const m=plist.match(new RegExp('<key>'+key+'</key>\\s*<string>([^<]+)</string>'));assert.ok(m,key);assert.doesNotMatch(m[1],/beta|development/i);}
 await access(new URL('Assets.xcassets/LaunchBackground.colorset/Contents.json',ios));
 const logo=JSON.parse(await read('Assets.xcassets/LaunchLogo.imageset/Contents.json'));
 for(const image of logo.images)await access(new URL('Assets.xcassets/LaunchLogo.imageset/'+image.filename,ios));
});

test('Debug Info.plist properties match the Release launch screen and export answer',async()=>{
 const yml=await read('project.yml');
 assert.match(yml,/UIColorName: LaunchBackground/);
 assert.match(yml,/UIImageName: LaunchLogo/);
 assert.match(yml,/ITSAppUsesNonExemptEncryption: false/);
 assert.match(yml,/UISupportedInterfaceOrientations~ipad:/);
});

test('Version and build number have one source and bundle IDs are not placeholders',async()=>{
 const yml=await read('project.yml'),xcconfig=await read('Configuration/Beta.xcconfig');
 assert.equal(yml.match(/MARKETING_VERSION:/g)?.length,1);
 assert.equal(yml.match(/CURRENT_PROJECT_VERSION:/g)?.length,1);
 assert.match(yml,/MARKETING_VERSION: \d+\.\d+\.\d+\n/);
 assert.match(yml,/CURRENT_PROJECT_VERSION: \d+\n/);
 assert.doesNotMatch(xcconfig,/^\s*(MARKETING_VERSION|CURRENT_PROJECT_VERSION)\s*=/m);
 assert.doesNotMatch(yml+xcconfig,/com\.example/);
 assert.match(xcconfig,/^BETA_BUNDLE_IDENTIFIER = [A-Za-z0-9]+(\.[A-Za-z0-9-]+){2,}$/m);
});

// PNG colour type 2 (RGB) has no alpha channel; App Store icons must be opaque.
test('App icon is an opaque 1024 px PNG with dark and tinted variants',async()=>{
 const dir=new URL('Assets.xcassets/AppIcon.appiconset/',ios);
 const contents=JSON.parse(await readFile(new URL('Contents.json',dir),'utf8'));
 const primary=contents.images.find(i=>!i.appearances);
 assert.equal(primary.size,'1024x1024');
 const png=await readFile(new URL(primary.filename,dir));
 assert.equal(png.readUInt32BE(16),1024);assert.equal(png.readUInt32BE(20),1024);
 assert.equal(png[25],2,'primary icon must be RGB without alpha');
 const looks=contents.images.flatMap(i=>i.appearances?.map(a=>a.value)??[]);
 assert.deepEqual(looks.sort(),['dark','tinted']);
 for(const image of contents.images)await access(new URL(image.filename,dir));
});

async function swiftFiles(dir){const out=[];for(const entry of await readdir(dir,{withFileTypes:true})){const path=join(dir,entry.name);if(entry.isDirectory()){if(entry.name!=='Tests'&&entry.name!=='.build')out.push(...await swiftFiles(path));}else if(entry.name.endsWith('.swift'))out.push(path);}return out;}

// App Review 3.1.1/3.1.3: billing is web-only, so the app must not show prices
// or steer customers to buy elsewhere. Showing the current plan is allowed.
test('iOS app text has no prices, purchase calls to action or checkout links',async()=>{
 const files=await swiftFiles(new URL('.',ios).pathname);
 assert.ok(files.length>10);
 const forbidden=/pricing|price|₦|\bNGN\b|naira|subscri|checkout|paystack|upgrade|buy\b|purchase|\/billing|per month|\/month|\/year/i;
 const offenders=[];
 for(const file of files){const source=await readFile(file,'utf8');for(const literal of source.match(/"(?:[^"\\\n]|\\.)*"/g)??[])if(forbidden.test(literal))offenders.push(file.split('apps/ios/')[1]+': '+literal);}
 assert.deepEqual(offenders,[]);
});

test('Required-reason APIs used by the app are declared in the privacy manifest',async()=>{
 const manifest=await read('PrivacyInfo.xcprivacy');
 const files=await swiftFiles(new URL('.',ios).pathname);
 const source=(await Promise.all(files.map(f=>readFile(f,'utf8')))).join('\n');
 if(/contentModificationDateKey|creationDateKey|\.modificationDate\b(?!\s*:)/.test(source))assert.match(manifest,/NSPrivacyAccessedAPICategoryFileTimestamp[\s\S]*?C617\.1/);
 if(/UserDefaults/.test(source))assert.match(manifest,/NSPrivacyAccessedAPICategoryUserDefaults/);
 if(/volumeAvailableCapacity|systemFreeSize/.test(source))assert.match(manifest,/NSPrivacyAccessedAPICategoryDiskSpace/);
});

test('Login reports the installed app version and production builds skip the staging fingerprint',async()=>{
 const auth=await read('Packages/HealthClient/Sources/HealthClient/AuthAPI.swift');
 assert.doesNotMatch(auth,/"appVersion":\s*"\d/);
 assert.match(auth,/CFBundleShortVersionString/);
 // An empty fingerprint in a production build must not be treated as a binding.
 for(const path of ['Packages/BackupEngine/Sources/BackupEngine/HTTPMultipartAPI.swift','Packages/RestoreEngine/Sources/RestoreEngine/HTTPRestoreAPI.swift']){const s=await read(path);assert.equal(s.match(/forInfoDictionaryKey:"BetaDeploymentFingerprint"/g)?.length,1,path);assert.match(s,/!value\.isEmpty/);}
 assert.match(auth,/isEmpty == false/);
});

test('TestFlight workflow builds production, checks the signed app and never stores the key',async()=>{
 const wf=await readFile(new URL('../../.github/workflows/ios-testflight.yml',import.meta.url),'utf8');
 assert.match(wf,/^on:\n  workflow_dispatch:/m);
 assert.match(wf,/BETA_ENVIRONMENT: production/);
 assert.match(wf,/BETA_DEPLOYMENT_FINGERPRINT: ""/);
 assert.match(wf,/node scripts\/beta-release-preflight\.mjs/);
 assert.match(wf,/secrets\.APP_STORE_CONNECT_KEY_P8/);
 assert.match(wf,/if: always\(\)\n\s+run: rm -rf "\$RUNNER_TEMP\/asc"/);
 assert.doesNotMatch(wf,/echo[^\n]*ASC_KEY_P8/);
});
