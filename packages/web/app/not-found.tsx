import type { Metadata } from 'next';
import Link from 'next/link';
import { AxyonLogo } from '@/components/AxyonLogo';

export const metadata: Metadata = { title: 'No page here' };

/** An address that leads nowhere: whose page this is, what happened, and the way back. */
export default function NotFound() {
  return (
    <main className="nowhere">
      <AxyonLogo height={28} />
      <div className="card stack" style={{ gap: 12, justifyItems: 'center', textAlign: 'center', padding: '32px 28px', maxWidth: 420 }}>
        <h1 className="heading" style={{ fontSize: 20 }}>There’s no page at this address</h1>
        <p className="muted">The link may be old, or part of it may be missing. If someone sent it to you, ask them to send it again.</p>
        <Link className="btn btn-primary" href="/" style={{ marginTop: 6 }}>Go to Axyon</Link>
      </div>
    </main>
  );
}
