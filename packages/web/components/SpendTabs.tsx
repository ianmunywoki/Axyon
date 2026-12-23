'use client';

import { ClipboardList, Coins, ReceiptText, Store } from 'lucide-react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { canOpen } from '@/lib/access';
import { useCompany } from './Shell';

/** Bills, the suppliers who send them, and petty cash: everything going out. */
export function SpendTabs({ companyId }: { companyId: string }) {
  const path = usePathname();
  const { can } = useCompany();
  const base = `/c/${companyId}/spend`;
  const tabs = [
    { href: base, label: 'Bills', icon: ReceiptText, on: path === base || path.startsWith(`${base}/bills`), show: canOpen('bills', can) },
    { href: `${base}/orders`, label: 'Orders', icon: ClipboardList, on: path.startsWith(`${base}/orders`), show: canOpen('purchaseOrders', can) },
    { href: `${base}/suppliers`, label: 'Suppliers', icon: Store, on: path.startsWith(`${base}/suppliers`), show: canOpen('suppliers', can) },
    { href: `${base}/petty-cash`, label: 'Petty cash', icon: Coins, on: path.startsWith(`${base}/petty-cash`), show: canOpen('pettyCash', can) },
  ].filter((t) => t.show);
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
