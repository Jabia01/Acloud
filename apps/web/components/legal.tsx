import React from 'react';
import Link from 'next/link';
import {PublicHeader,PublicFooter} from './brand';
import {publishedNotice,SUPPORT_EMAIL,type LegalKind} from '../lib/legal';

const names:Record<LegalKind,string>={privacy:'Privacy policy',terms:'Terms of service'};

export function LegalPage({kind}:{kind:LegalKind}){
 const notice=publishedNotice(kind);
 return <><PublicHeader/><main className="status-page legal-page">
  <span className="eyebrow">{names[kind]}</span>
  {notice?<>
   <h1>{notice.title}</h1>
   <p><small>Version {notice.version} · Effective {notice.effective}</small></p>
   {notice.sections.map(s=><section key={s.heading}><h2>{s.heading}</h2>{s.paragraphs.map((p,i)=><p key={i}>{p}</p>)}</section>)}
  </>:<>
   <h1>Our {names[kind].toLowerCase()} is being finalised.</h1>
   <p role="status">Acloud is in private beta. The full {names[kind].toLowerCase()} will be published here before Acloud opens to the public.</p>
  </>}
  <p>Questions? Email <a href={`mailto:${SUPPORT_EMAIL}`}>{SUPPORT_EMAIL}</a> or use the <Link href="/privacy/request">privacy request page</Link>.</p>
 </main><PublicFooter/></>;
}
