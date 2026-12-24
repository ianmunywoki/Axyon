'use client';

import { BookOpen, LifeBuoy, MessageSquareQuote } from 'lucide-react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import '@/app/desk-knowledge.css';
import { canOpen } from '@/lib/access';
import { useCompany } from './Shell';

/** Clients' requests, the articles that answer them, and the replies people keep. Shown when there is more than one to go to. */
export function DeskTabs({ companyId }: { companyId: string }) {
  const path = usePathname();
  const { can } = useCompany();
  const base = `/c/${companyId}/help-desk`;
  const tabs = [
    { href: base, label: 'Requests', icon: LifeBuoy, show: canOpen('helpDesk', can) },
    { href: `${base}/articles`, label: 'Help articles', icon: BookOpen, show: canOpen('helpArticles', can) },
    { href: `${base}/replies`, label: 'Saved replies', icon: MessageSquareQuote, show: canOpen('savedReplies', can) },
  ].filter((t) => t.show);
  if (tabs.length < 2) return null;
  return (
    <nav className="sales-tabs desk-tabs" aria-label="Help desk" style={{ '--tab-vt': 'tab-desk' } as React.CSSProperties}>
      {tabs.map((t) => {
        const Icon = t.icon;
        return (
          <Link key={t.href} href={t.href} aria-current={path === t.href ? 'page' : undefined}>
            <Icon size={15} strokeWidth={1.7} aria-hidden /> {t.label}
          </Link>
        );
      })}
    </nav>
  );
}
