'use client';

import { FileSignature, FileText, Repeat, Wallet } from 'lucide-react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useCompany } from './Shell';

/** Quotes, invoices and the money that comes in for them live together under Sales. */
export function SalesTabs({ companyId }: { companyId: string }) {
  const path = usePathname();
  const { can } = useCompany();
  const base = `/c/${companyId}`;
  const tabs = [
    { href: `${base}/quotes`, label: 'Quotes', icon: FileSignature },
    { href: `${base}/invoices`, label: 'Invoices', icon: FileText },
    ...(can('payments:view') ? [{ href: `${base}/money-in`, label: 'Money in', icon: Wallet }] : []),
    { href: `${base}/recurring`, label: 'Repeating', icon: Repeat },
  ];
  return (
    <nav className="sales-tabs" aria-label="Sales" style={{ '--tab-vt': 'tab-sales' } as React.CSSProperties}>
      {tabs.map((t) => {
        const Icon = t.icon;
        const on = path === t.href || path.startsWith(`${t.href}/`);
        return (
          <Link key={t.href} href={t.href} aria-current={on ? 'page' : undefined}>
            <Icon size={15} strokeWidth={1.7} aria-hidden /> {t.label}
          </Link>
        );
      })}
    </nav>
  );
}
