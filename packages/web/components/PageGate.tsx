'use client';

import { Lock } from 'lucide-react';
import { usePathname } from 'next/navigation';
import { refusedPage } from '@/lib/access';
import { useCompany } from './Shell';

/** Shows a page, or, to someone it is closed to, its name and why: nothing of the page itself, and nothing to fill in. */
export function PageGate({ children }: { children: React.ReactNode }) {
  const { companyId, can, holdsGoods } = useCompany();
  const refused = refusedPage(usePathname().slice(`/c/${companyId}`.length).replace(/\/$/, ''), can, holdsGoods);
  if (!refused) return <>{children}</>;
  return (
    <main className="page page-narrow">
      <h1 className="title">{refused.title}</h1>
      <p className="note note-info" role="status" style={{ justifySelf: 'start' }}>
        <Lock size={16} aria-hidden style={{ flex: 'none', marginTop: 2 }} />
        <span>{refused.message}</span>
      </p>
    </main>
  );
}
