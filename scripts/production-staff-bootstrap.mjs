// One-time production staff bootstrap (ACL-005). Production refuses ALLOW_ADMIN_BOOTSTRAP
// and every staff ceremony needs two existing superadmins, so the first two
// superadmins are created together here, each proving possession of their own
// authenticator app. It refuses to run once any staff account exists.
//
// Run on a trusted computer from the repository root after `npm ci` and
// `npm run build --workspace @backup/shared && npm run build --workspace @backup/api`:
//   node --env-file=<private operator env file> scripts/production-staff-bootstrap.mjs --apply
// The env file needs NODE_ENV=production, APP_ENV=production, DATABASE_URL (the
// migrator login, sslmode=verify-full), DATABASE_CA_FILE and the production
// MFA_ENCRYPTION_KEY. Nothing secret is printed except each person's own
// authenticator setup key, shown only while they add it to their app.
import {randomBytes,randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';

const ALPHABET='ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export function base32(buffer){let bits=0,value=0,out='';for(const byte of buffer){value=(value<<8)|byte;bits+=8;while(bits>=5){out+=ALPHABET[(value>>>(bits-5))&31];bits-=5;}}if(bits>0)out+=ALPHABET[(value<<(5-bits))&31];return out;}
export function otpauthUri(secret,account,issuer='Acloud Staff'){return 'otpauth://totp/'+encodeURIComponent(issuer+':'+account)+'?secret='+base32(secret)+'&issuer='+encodeURIComponent(issuer)+'&algorithm=SHA1&digits=6&period=30';}

// Accepts the current or previous 30-second code, so a person typing slowly is not refused.
export function confirmedStep(totp,secret,code,now=Date.now()){const step=Math.floor(now/30000);for(const s of [step,step-1])if(typeof code==='string'&&/^\d{6}$/.test(code)&&totp(secret,s)===code)return step;return null;}

export function checkOperatorEnvironment(e=process.env){
 if(e.NODE_ENV!=='production'||e.APP_ENV!=='production')throw new Error('Production operator environment required');
 if(!e.DATABASE_CA_FILE)throw new Error('Verified database TLS required');
 const u=new URL(e.DATABASE_URL??'');if(u.searchParams.get('sslmode')!=='verify-full')throw new Error('Verified database TLS required');
 if(!/^[a-f0-9]{64}$/.test(e.MFA_ENCRYPTION_KEY??''))throw new Error('Production MFA_ENCRYPTION_KEY required');
 return u;
}

// people: [{email:{display,normalized},passwordHash,secret:Buffer,step}] x2, already verified.
export async function bootstrapStaff(c,people,{encrypt}){
 if(people.length!==2||people[0].email.normalized===people[1].email.normalized)throw new Error('Two different people required');
 for(const p of people)if(!Number.isSafeInteger(p.step)||typeof p.passwordHash!=='string'||!p.passwordHash.startsWith('$argon2id$'))throw new Error('Verified staff details required');
 const ids=[randomUUID(),randomUUID()],correlation=randomUUID();
 await c.query('BEGIN');
 try{
  await c.query('SET LOCAL search_path = backup_beta');
  await c.query('SELECT id FROM internal_admin_control WHERE id=true FOR UPDATE');
  if((await c.query('SELECT count(*)::int AS n FROM internal_admins')).rows[0].n!==0)throw Object.assign(new Error('Staff accounts already exist; bootstrap is one-time only'),{code:'BOOTSTRAP_DONE'});
  for(const [i,p] of people.entries()){
   await c.query("INSERT INTO internal_admins(id,email,email_normalized,password_hash,role) VALUES($1,$2,$3,$4,'SUPERADMIN')",[ids[i],p.email.display,p.email.normalized,p.passwordHash]);
   await c.query("INSERT INTO staff_credentials(id,admin_id,kind,encrypted_secret,last_step) VALUES($1,$2,'TOTP',$3,$4)",[randomUUID(),ids[i],encrypt(p.secret,ids[i]),p.step]);
  }
  // Each new superadmin is recorded as approved by the other one.
  for(const i of [0,1])await c.query("INSERT INTO security_audit(id,actor_type,actor_id,role,action,target_type,target_id,correlation_id,outcome,summary) VALUES($1,'OPERATOR',$2,'SUPERADMIN','STAFF_BOOTSTRAP','staff',$3,$4,'COMPLETED',$5)",[randomUUID(),ids[1-i],ids[i],correlation,JSON.stringify({approverId:ids[1-i],authenticator:'TOTP',dualPresence:true})]);
  await c.query('COMMIT');
 }catch(error){await c.query('ROLLBACK').catch(()=>{});throw error;}
 return ids;
}

async function prompt(rl,question,hidden=false){
 if(!hidden)return (await rl.question(question)).trim();
 const out=process.stdout,write=out.write.bind(out);out.write(question);
 out.write=chunk=>typeof chunk==='string'&&chunk.includes('\n')?write('\n'):true;
 try{return await rl.question('');}finally{out.write=write;}
}

async function main(){
 if(!process.argv.includes('--apply'))throw new Error('Explicit --apply required');
 const url=checkOperatorEnvironment();
 const [{totp,encryptMFA},{email,password},argon2,pg,{createInterface}]=await Promise.all([import('../apps/api/dist/hardening/staff-mfa.js'),import('../apps/api/dist/auth/input.js'),import('argon2'),import('pg'),import('node:readline/promises')]);
 const rl=createInterface({input:process.stdin,output:process.stdout,terminal:true});
 const people=[];
 try{
  console.info('Production staff bootstrap: creating the first TWO superadmins. Both people must be here.\n');
  for(const n of [1,2]){
   console.info(`--- Superadmin ${n} of 2 ---`);
   let address;try{address=email(await prompt(rl,'Work email: '));}catch{throw new Error('That email address is not valid');}
   if(people.some(p=>p.email.normalized===address.normalized))throw new Error('Each superadmin needs a different email');
   let pw;try{pw=password(await prompt(rl,'New staff password, 12+ characters (hidden): ',true));}catch{throw new Error('Password must be at least 12 characters');}
   if(pw!==await prompt(rl,'Type it again (hidden): ',true))throw new Error('Passwords did not match');
   const secret=randomBytes(20);
   console.info('\nIn your authenticator app choose "Add account" > "Enter a setup key":');
   console.info('  Account: '+address.display+'\n  Key:     '+base32(secret).replace(/(.{4})/g,'$1 ').trim()+'\n  Type:    Time based');
   console.info('Or paste this link into an app that accepts otpauth links:\n  '+otpauthUri(secret,address.display)+'\n');
   const step=confirmedStep(totp,secret,await prompt(rl,'6-digit code now showing in the app: '));
   if(step===null)throw new Error('Authenticator code did not match; nothing was saved. Start again.');
   people.push({email:address,passwordHash:await argon2.hash(pw,{type:argon2.argon2id,memoryCost:65536,timeCost:3,parallelism:1,hashLength:32}),secret,step});
   process.stdout.write('\x1b[2J\x1b[H');
   console.info(`Superadmin ${n} confirmed. Screen cleared.\n`);
  }
 }finally{rl.close();}
 if(process.env.DATABASE_CA_FILE)url.searchParams.delete('sslmode');
 const client=new pg.default.Client({connectionString:url.href,ssl:{rejectUnauthorized:true,ca:readFileSync(process.env.DATABASE_CA_FILE,'utf8')},connectionTimeoutMillis:15000});
 await client.connect();
 try{
  const ids=await bootstrapStaff(client,people,{encrypt:encryptMFA});
  console.info('Both superadmins created and audited.');
  console.info('Superadmin 1 id: '+ids[0]+'\nSuperadmin 2 id: '+ids[1]);
  console.info('Keep these two ids: launch evidence needs one as operator and the other as approver.');
 }finally{for(const p of people)p.secret.fill(0);await client.end();}
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 main().catch(error=>{console.error(error?.code==='BOOTSTRAP_DONE'||/^(Two|Each|Passwords?|Authenticator|Explicit|Production|Verified|That email)/.test(error?.message??'')?error.message:'Bootstrap failed; nothing was saved. Details withheld.');process.exitCode=1;});
}
