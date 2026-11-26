'use client';

import { Check, Monitor, Moon, Sun } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

export type Theme = 'light' | 'dark' | 'system';

const OPTIONS: { value: Theme; label: string; icon: typeof Sun }[] = [
  { value: 'light', label: 'Light', icon: Sun },
  { value: 'dark', label: 'Dark', icon: Moon },
  { value: 'system', label: 'Automatic', icon: Monitor },
];

function readTheme(): Theme {
  const m = /(?:^|;\s*)axyon_theme=(light|dark|system)/.exec(document.cookie);
  return (m?.[1] as Theme) ?? 'system';
}

/** Saved in a cookie for a year, so the server draws the right colours on the next visit. Not sensitive. */
export function setTheme(theme: Theme) {
  document.cookie = `axyon_theme=${theme}; path=/; max-age=31536000; samesite=lax`;
  if (theme === 'system') document.documentElement.removeAttribute('data-theme');
  else document.documentElement.setAttribute('data-theme', theme);
}

/** The quick light / dark switch in the side rail, just above Settings. */
export function ThemeSwitch() {
  const [theme, setState] = useState<Theme>('system');
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => setState(readTheme()), []);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => ref.current && !ref.current.contains(e.target as Node) && setOpen(false);
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', esc);
    return () => {
      document.removeEventListener('mousedown', close);
      document.removeEventListener('keydown', esc);
    };
  }, [open]);

  const current = OPTIONS.find((o) => o.value === theme)!;
  const Icon = current.icon;
  return (
    <div ref={ref} style={{ position: 'relative' }}>
      <button className="rail-item rail-button" aria-label={`Appearance: ${current.label}`} aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        <Icon size={20} strokeWidth={1.7} aria-hidden />
        {!open && <span className="tip">Appearance</span>}
      </button>
      {open && (
        <div className="menu theme-menu" role="menu" aria-label="Appearance">
          {OPTIONS.map((o) => {
            const I = o.icon;
            return (
              <button
                key={o.value}
                role="menuitemradio"
                aria-checked={theme === o.value}
                onClick={() => {
                  setTheme(o.value);
                  setState(o.value);
                  setOpen(false);
                }}
              >
                <I size={16} aria-hidden /> {o.label}
                {theme === o.value && <Check size={15} aria-hidden style={{ marginLeft: 'auto' }} />}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
