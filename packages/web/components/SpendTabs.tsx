'use client';

import { ReceiptText, Store } from 'lucide-react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';

/** Bills and the suppliers who send them: everything going out. */
export function SpendTabs({ companyId }: { companyId: string }) {
  const path = usePathname();
  const base = `/c/${companyId}/spend`;
  const tabs = [
    { href: base, label: 'Bills', icon: ReceiptText, on: path === base || path.startsWith(`${base}/bills`) },
    { href: `${base}/suppliers`, label: 'Suppliers', icon: Store, on: path.startsWith(`${base}/suppliers`) },
  ];
  return (
    <nav className="sales-tabs" aria-label="Spend">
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
