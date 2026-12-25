import type { Metadata } from 'next';

// "How did we do?": the address is the key, so it is never indexed or passed on to other sites.
export const metadata: Metadata = {
  title: { absolute: 'How did we do?' },
  robots: { index: false, follow: false, nocache: true },
  referrer: 'no-referrer',
};

export default function RateLayout({ children }: { children: React.ReactNode }) {
  return children;
}
