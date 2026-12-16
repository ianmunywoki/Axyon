'use client';

import { Coins, ReceiptText, Store } from 'lucide-react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useCompany } from './Shell';

/** Bills, the suppliers who send them, and petty cash: everything going out. */
export function SpendTabs({ companyId }: { companyId: string }) {
  const path = usePathname();
  const { can } = useCompany();
  const base = `/c/${companyId}/spend`;
  const tabs = [
    { href: base, label: 'Bills', icon: ReceiptText, on: path === base || path.startsWith(`${base}/bills`) },
    { href: `${base}/suppliers`, label: 'Suppliers', icon: Store, on: path.startsWith(`${base}/suppliers`) },
    ...(can('pettycash:view') ? [{ href: `${base}/petty-cash`, label: 'Petty cash', icon: Coins, on: path.startsWith(`${base}/petty-cash`) }] : []),
  ];
  return (
    <nav className="sales-tabs" aria-label="Spend" style={{ '--tab-vt': 'tab-spend' } as React.CSSProperties}>
      {tabs.map((t) => {
        const Icon = t.icon;
        return (
          <Link key={t.href} href={t.href} aria-current={t.on ? 'page' : undefined}>
            <Icon size={15} strokeWidth={1.7} aria-hidden /> {t.label}
          </Link>
        );
      })}
    </nav>
  );
}
