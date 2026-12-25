'use client';

import type { LucideIcon } from 'lucide-react';
import Link from 'next/link';
import { useEffect, useRef } from 'react';

export interface SectionTab { href: string; label: string; icon: LucideIcon; on: boolean }

/**
 * The tabs along the top of a section (Sales, Spend, People…). One strip on every width: where the
 * window is narrower than the tabs, the strip scrolls inside itself, with the tab you are on in view,
 * and the page stays still. With only one tab there is nothing to choose, so nothing is drawn.
 */
export function SectionTabs({ name, tabs }: { name: string; tabs: SectionTab[] }) {
  const strip = useRef<HTMLElement>(null);
  const at = tabs.find((t) => t.on)?.href;
  useEffect(() => {
    const box = strip.current;
    if (!box) return;
    const show = () => {
      const tab = box.querySelector<HTMLElement>('[aria-current="page"]');
      if (tab) box.scrollLeft = tab.offsetLeft - (box.clientWidth - tab.offsetWidth) / 2;
    };
    show();
    // A phone turned on its side, or a window made narrower.
    const size = new ResizeObserver(show);
    size.observe(box);
    return () => size.disconnect();
  }, [at, tabs.length]);
  if (tabs.length < 2) return null;
  return (
    <nav ref={strip} className="sales-tabs no-print" aria-label={name} style={{ '--tab-vt': `tab-${name.toLowerCase().replace(/ /g, '-')}` } as React.CSSProperties}>
      {tabs.map(({ href, label, icon: Icon, on }) => (
        <Link key={href} href={href} aria-current={on ? 'page' : undefined}>
          <Icon size={15} strokeWidth={1.7} aria-hidden /> {label}
        </Link>
      ))}
    </nav>
  );
}
