// Published legal notices. A notice stays null until its text has been
// approved by the operator and counsel; pages then show a holding message
// instead of draft text. Drafts for review live in docs/legal/.
// Publishing = replace null with the approved text and bump `version`.
export type LegalSection={heading:string;paragraphs:string[]};
export type LegalNotice={title:string;version:string;effective:string;sections:LegalSection[]};
export type LegalKind='privacy'|'terms';

export const SUPPORT_EMAIL='Support247.acloud@useacloud.com';

export const PUBLISHED_NOTICES:Record<LegalKind,LegalNotice|null>={privacy:null,terms:null};

const unresolved=/\[[^\]]*(CONFIRM|TO BE|INSERT|TBD)[^\]]*\]/i;
const version=/^\d{4}-\d{2}-\d{2}$/;

// Rejects anything that still carries draft placeholders, so a draft can never
// be published by accident.
export function validateNotice(n:LegalNotice){
 if(!n.title.trim()||!version.test(n.version)||!version.test(n.effective)||n.sections.length===0)throw new Error('Incomplete legal notice');
 for(const s of n.sections){if(!s.heading.trim()||s.paragraphs.length===0)throw new Error('Incomplete legal notice');for(const text of [s.heading,...s.paragraphs])if(unresolved.test(text))throw new Error('Unresolved placeholder in legal notice');}
 return n;
}

export function publishedNotice(kind:LegalKind,notices:Record<LegalKind,LegalNotice|null>=PUBLISHED_NOTICES){const n=notices[kind];return n?validateNotice(n):null;}
