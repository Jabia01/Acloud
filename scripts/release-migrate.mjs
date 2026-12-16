import {pathToFileURL} from 'node:url';
import {migrate} from './migrate.mjs';
// Hosted migration job. Staging binds BETA_*; ACL-005 production binds PRODUCTION_*.
// Both require the dedicated migrator login, verified TLS and an explicit database name.
export function migrationBinding(e=process.env){
 const production=e.APP_ENV==='production';
 if(e.NODE_ENV!=='production'||!['staging','production'].includes(e.APP_ENV)||!e.DATABASE_CA_FILE)throw new Error('Reviewed hosted migration configuration required');
 const name=production?e.PRODUCTION_DATABASE_NAME:e.BETA_DATABASE_NAME,role=production?e.PRODUCTION_MIGRATION_ROLE:e.BETA_MIGRATION_ROLE;
 if(!name||!role)throw new Error('Reviewed hosted migration configuration required');
 const u=new URL(e.DATABASE_URL);
 if(u.pathname.slice(1)!==name||u.searchParams.get('sslmode')!=='verify-full'||decodeURIComponent(u.username)!==role)throw new Error('Migration identity mismatch');
 if(production&&e.PRODUCTION_DATABASE_HOST&&u.hostname!==e.PRODUCTION_DATABASE_HOST)throw new Error('Migration identity mismatch');
 return{environment:e.APP_ENV};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 if(!process.argv.includes('--apply'))throw new Error('Explicit --apply required');
 migrationBinding();
 try{console.info(JSON.stringify({applied:await migrate(),result:'PASS'}));}catch{console.error('Release migration failed; sensitive details withheld.');process.exitCode=1;}
}
