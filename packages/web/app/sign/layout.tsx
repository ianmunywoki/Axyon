import type { Metadata } from 'next';

// Where a client signs a document: the address is the key, so it is never indexed or passed on to other sites.
export const metadata: Metadata = {
  title: { absolute: 'A document to sign' },
  robots: { index: false, follow: false, nocache: true },
  referrer: 'no-referrer',
};

export default function SignLayout({ children }: { children: React.ReactNode }) {
  return children;
}
