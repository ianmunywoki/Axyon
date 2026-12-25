'use client';

import { ArrowLeftRight, ClipboardCheck, MapPin, Package, PackageCheck } from 'lucide-react';
import { usePathname } from 'next/navigation';
import { canOpen } from '@/lib/access';
import { useCompany } from './Shell';
import { SectionTabs } from './SectionTabs';

/** Goods, receiving them, counting them, their movements and where they are kept. */
export function StockTabs({ companyId }: { companyId: string }) {
  const path = usePathname();
  const { can } = useCompany();
  const base = `/c/${companyId}/stock`;
  const tabs = [
    { href: base, label: 'Items', icon: Package, on: path === base || path.startsWith(`${base}/items`), show: canOpen('stock', can) },
    { href: `${base}/receive`, label: 'Receive', icon: PackageCheck, on: path.startsWith(`${base}/receive`), show: canOpen('stockReceive', can) },
    { href: `${base}/counts`, label: 'Counts', icon: ClipboardCheck, on: path.startsWith(`${base}/counts`), show: canOpen('stockCounts', can) },
    { href: `${base}/movements`, label: 'Movements', icon: ArrowLeftRight, on: path.startsWith(`${base}/movements`), show: canOpen('stockMovements', can) },
    { href: `${base}/locations`, label: 'Locations', icon: MapPin, on: path.startsWith(`${base}/locations`), show: canOpen('stockLocations', can) },
  ].filter((t) => t.show);
  return <SectionTabs name="Stock" tabs={tabs} />;
}
