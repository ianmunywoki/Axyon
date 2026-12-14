'use client';

import { FileSignature, FileText, Repeat } from 'lucide-react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';

/** Quotes and invoices live together under Sales: one place for everything sent to clients. */
export function SalesTabs({ companyId }: { companyId: string }) {
  const path = usePathname();
  const base = `/c/${companyId}`;
  const tabs = [
    { href: `${base}/quotes`, label: 'Quotes', icon: FileSignature },
    { href: `${base}/invoices`, label: 'Invoices', icon: FileText },
    { href: `${base}/recurring`, label: 'Repeating', icon: Repeat },
  ];
  return (
    <nav className="sales-tabs" aria-label="Sales">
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
