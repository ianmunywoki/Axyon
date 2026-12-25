'use client';

import { ClipboardList, Coins, ReceiptText, Store } from 'lucide-react';
import { usePathname } from 'next/navigation';
import { canOpen } from '@/lib/access';
import { useCompany } from './Shell';
import { SectionTabs } from './SectionTabs';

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
  return <SectionTabs name="Spend" tabs={tabs} />;
}
