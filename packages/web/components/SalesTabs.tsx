'use client';

import { FileSignature, FileText, Landmark, Repeat, Wallet } from 'lucide-react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useEffect, useRef } from 'react';
import { canOpen } from '@/lib/access';
import { useCompany } from './Shell';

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
  // On a phone the tabs are wider than the screen and slide: keep the one you're on in sight.
  const nav = useRef<HTMLElement>(null);
  useEffect(() => {
    const on = nav.current?.querySelector<HTMLElement>('[aria-current]');
    if (nav.current && on) nav.current.scrollLeft = on.offsetLeft - nav.current.offsetLeft - (nav.current.clientWidth - on.clientWidth) / 2;
  }, [path]);
  return (
    <nav ref={nav} className="sales-tabs" aria-label="Sales" style={{ '--tab-vt': 'tab-sales' } as React.CSSProperties}>
      {tabs.map((t) => {
        const Icon = t.icon;
        // Statements live under Money in's address but have a tab of their own.
        const on = (path === t.href || path.startsWith(`${t.href}/`)) && !(t.label === 'Money in' && path.startsWith(`${t.href}/statements`));
        return (
          <Link key={t.href} href={t.href} aria-current={on ? 'page' : undefined}>
            <Icon size={15} strokeWidth={1.7} aria-hidden /> {t.label}
          </Link>
        );
      })}
    </nav>
  );
}
