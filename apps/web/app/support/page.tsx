import Link from 'next/link';
import {PublicHeader,PublicFooter} from '../../components/brand';
import {SUPPORT_EMAIL} from '../../lib/legal';
export const metadata={title:'Support'};
export default function Page(){
 return <><PublicHeader/><main className="status-page legal-page">
  <span className="eyebrow">Support</span>
  <h1>How can we help?</h1>
  <p>Email <a href={`mailto:${SUPPORT_EMAIL}`}>{SUPPORT_EMAIL}</a>. Never send your password, verification codes or payment card details by email.</p>
  <section><h2>Common questions</h2>
   <h3>Does backing up remove photos from my phone?</h3><p>No. Acloud never deletes originals from your device.</p>
   <h3>When is a photo or video safe?</h3><p>Only when the app shows it as Protected. That status appears after our server has checked the saved copy byte for byte.</p>
   <h3>What happens if a payment fails?</h3><p>Your saved backups are not deleted because a payment failed. We will contact you about your plan.</p>
   <h3>How do I get a copy of my data or delete my account?</h3><p>Use the <Link href="/privacy/request">privacy request page</Link> or the options under Account after you sign in.</p>
  </section>
  <p><Link href="/status">Check service status</Link></p>
 </main><PublicFooter/></>;
}
