'use client';

import { FileSignature, FileText, Repeat, Wallet } from 'lucide-react';
import { usePathname } from 'next/navigation';
import { canOpen } from '@/lib/access';
import { useCompany } from './Shell';
import { SectionTabs } from './SectionTabs';

/** Quotes, invoices and the money that comes in for them live together under Sales. */
export function SalesTabs({ companyId }: { companyId: string }) {
  const path = usePathname();
  const { can } = useCompany();
  const base = `/c/${companyId}`;
  const tabs = [
    { href: `${base}/quotes`, label: 'Quotes', icon: FileSignature, show: canOpen('quotes', can) },
    { href: `${base}/invoices`, label: 'Invoices', icon: FileText, show: canOpen('invoices', can) },
    { href: `${base}/money-in`, label: 'Money in', icon: Wallet, show: canOpen('moneyIn', can) },
    { href: `${base}/recurring`, label: 'Repeating', icon: Repeat, show: canOpen('recurring', can) },
  ].filter((t) => t.show);
  return <SectionTabs name="Sales" tabs={tabs.map((t) => ({ ...t, on: path === t.href || path.startsWith(`${t.href}/`) }))} />;
}
