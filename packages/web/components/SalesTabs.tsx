'use client';

import { FileSignature, FileText, Landmark, Repeat, Wallet } from 'lucide-react';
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
    { href: `${base}/money-in/statements`, label: 'Statements', icon: Landmark, show: canOpen('statements', can) },
    { href: `${base}/recurring`, label: 'Repeating', icon: Repeat, show: canOpen('recurring', can) },
  ].filter((t) => t.show);
  // Statements live under Money in's address but have a tab of their own.
  const at = (href: string) => (path === href || path.startsWith(`${href}/`)) && !(href === `${base}/money-in` && path.startsWith(`${href}/statements`));
  return <SectionTabs name="Sales" tabs={tabs.map((t) => ({ ...t, on: at(t.href) }))} />;
}
