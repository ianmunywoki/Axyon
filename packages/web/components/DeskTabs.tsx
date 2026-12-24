'use client';

import { BookOpen, LifeBuoy, MessageSquareQuote } from 'lucide-react';
import { usePathname } from 'next/navigation';
import '@/app/desk-knowledge.css';
import { canOpen } from '@/lib/access';
import { SectionTabs } from './SectionTabs';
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
  return <SectionTabs name="Help desk" tabs={tabs.map((t) => ({ ...t, on: path === t.href }))} />;
}
