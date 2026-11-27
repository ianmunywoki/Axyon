import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: { absolute: 'Join a company · Axyon' },
  robots: { index: false, follow: false, nocache: true },
  referrer: 'no-referrer',
};

export default function JoinLayout({ children }: { children: React.ReactNode }) {
  return children;
}
