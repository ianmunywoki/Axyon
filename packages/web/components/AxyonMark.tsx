'use client';

import { ArrowUpRight, Keyboard } from 'lucide-react';
import Link from 'next/link';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { dialogKey, FOCUSABLE, trapTab } from '@/lib/focusTrap';
import { AXYON_VERSION } from '@/lib/version';
import { AxyonLogo } from './AxyonLogo';

/**
 * Axyon's signature at the foot of the rail. It never grows with the menu above it: grey at rest,
 * full colour on hover or focus. Clicking it (or Enter or Space) opens a small note about Axyon,
 * which keeps the keyboard inside it until it closes (Escape, a click outside, or following a link)
 * and then hands focus back to the mark.
 */
export function AxyonMark({ shortcutsHref, defaultOpen = false }: { shortcutsHref: string; defaultOpen?: boolean }) {
  const [open, setOpen] = useState(defaultOpen);
  const wrap = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const id = useId();

  const close = useCallback((refocus: boolean) => {
    setOpen(false);
    if (refocus) button.current?.focus();
  }, []);

  useEffect(() => {
    if (!open) return;
    panel.current?.focus();
    const outside = (e: PointerEvent) => {
      if (wrap.current && !wrap.current.contains(e.target as Node)) close(false);
    };
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [open, close]);

  const onKeyDown = (e: React.KeyboardEvent) => {
    const what = dialogKey(e.key);
    if (what === 'close') {
      e.preventDefault();
      e.stopPropagation();
      close(true);
    } else if (what === 'tab' && panel.current) {
      const items = Array.from(panel.current.querySelectorAll<HTMLElement>(FOCUSABLE));
      const next = trapTab(items.length, items.indexOf(document.activeElement as HTMLElement), e.shiftKey);
      if (next === null) return;
      e.preventDefault();
      (next < 0 ? panel.current : items[next])?.focus();
    }
  };

  return (
    <div className="rail-axyon-wrap" ref={wrap}>
      <button
        ref={button}
        type="button"
        className="rail-axyon"
        aria-label="About Axyon"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => (open ? close(false) : setOpen(true))}
      >
        <AxyonLogo kind="symbol" height={16} alt="" />
        {!open && <span className="tip">Axyon · by RADD</span>}
      </button>
      {open && (
        <div
          ref={panel}
          id={id}
          className="ax-about"
          role="dialog"
          aria-modal="true"
          aria-label="About Axyon"
          aria-describedby={`${id}-t ${id}-d`}
          tabIndex={-1}
          onKeyDown={onKeyDown}
        >
          <AxyonLogo kind="horizontal" height={22} alt="Axyon" />
          <p id={`${id}-t`} className="ax-about-line">One platform. Complete operational control.</p>
          <p id={`${id}-d`} className="ax-about-meta">
            Built by RADD in Nairobi
            <span aria-hidden> · </span>
            <span>Version {AXYON_VERSION}</span>
          </p>
          <div className="ax-about-links">
            <a href="https://radd.co.ke" target="_blank" rel="noopener noreferrer" onClick={() => close(false)}>
              radd.co.ke <ArrowUpRight size={14} aria-hidden />
              <span className="sr-only"> (opens in a new tab)</span>
            </a>
            <Link href={shortcutsHref} onClick={() => close(false)}>
              <Keyboard size={14} aria-hidden /> Keyboard shortcuts
            </Link>
          </div>
        </div>
      )}
    </div>
  );
}
