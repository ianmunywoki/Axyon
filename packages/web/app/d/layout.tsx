import type { Metadata } from 'next';

// A client's document link: never indexed, never passes the address on to other sites.
export const metadata: Metadata = {
  title: { absolute: 'Document' },
  robots: { index: false, follow: false, nocache: true },
  referrer: 'no-referrer',
};

export default function PublicLayout({ children }: { children: React.ReactNode }) {
  return children;
}
