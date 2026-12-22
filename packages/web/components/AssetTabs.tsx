'use client';

import { Armchair, Car, Headphones, Landmark, TrendingDown } from 'lucide-react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { canOpen } from '@/lib/access';
import { useCompany } from './Shell';

/** Assets: the register, small items, vehicles, depreciation and the tax view. Each tab only for those who may open it. */
export function AssetTabs({ companyId }: { companyId: string }) {
  const path = usePathname();
  const { can } = useCompany();
  const base = `/c/${companyId}/assets`;
  const under = (p: string) => path === p || path.startsWith(`${p}/`);
  const tabs = [
    { href: base, label: 'Register', icon: Armchair, show: canOpen('assets', can), on: path === base || (under(base) && !/\/assets\/(equipment|vehicles|depreciation|tax)(\/|$)/.test(path)) },
    { href: `${base}/equipment`, label: 'Small items', icon: Headphones, show: canOpen('equipment', can), on: under(`${base}/equipment`) },
    { href: `${base}/vehicles`, label: 'Vehicles', icon: Car, show: canOpen('vehicles', can), on: under(`${base}/vehicles`) },
    { href: `${base}/depreciation`, label: 'Depreciation', icon: TrendingDown, show: canOpen('depreciation', can), on: under(`${base}/depreciation`) },
    { href: `${base}/tax`, label: 'Tax view', icon: Landmark, show: canOpen('assetTax', can), on: under(`${base}/tax`) },
  ].filter((t) => t.show);
  if (tabs.length < 2) return null;
  return (
    <nav className="sales-tabs no-print" aria-label="Assets" style={{ '--tab-vt': 'tab-assets' } as React.CSSProperties}>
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
