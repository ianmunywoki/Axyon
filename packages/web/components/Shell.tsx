'use client';

import { BarChart3, Building2, Check, Contact, FileText, FolderKanban, HandCoins, Home, LogOut, Receipt, Search, Settings, ShieldCheck, SquareKanban, Users } from 'lucide-react';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { createContext, useCallback, useContext, useEffect, useRef, useState, ViewTransition } from 'react';
import { api, signInRedirect, type Look, type Me } from '@/lib/api';
import { initials, lookVars } from '@/lib/brand';
import { AxyonLogo } from './AxyonLogo';
import { endSession, onSessionEnd } from '@/lib/session';
import { watchWideTables } from '@/lib/wideTables';
import { CommandBar, commandBarShortcut, openCommandBar } from './CommandBar';
import { ThemeSwitch } from './ThemeSwitch';

interface CompanyCtx {
  me: Me;
  companyId: string;
  companyName: string;
  look: Look;
  permissions: Set<string>;
  can: (perm: string) => boolean;
  refreshLook: () => Promise<void>;
  logoUrl: string | null;
}

const Ctx = createContext<CompanyCtx | null>(null);
export function useCompany(): CompanyCtx {
  const c = useContext(Ctx);
  if (!c) throw new Error('useCompany outside Shell');
  return c;
}

/** Apply a company's colours to the whole document, so the page background matches too. */
export function applyLook(look: Look) {
  const vars = lookVars(look);
  for (const [k, v] of Object.entries(vars)) document.documentElement.style.setProperty(k, v);
}

export function Shell({ companyId, children }: { companyId: string; children: React.ReactNode }) {
  const router = useRouter();
  const pathname = usePathname();
  const [me, setMe] = useState<Me | null>(null);
  const [look, setLook] = useState<Look | null>(null);
  const [perms, setPerms] = useState<Set<string>>(new Set());
  const [menu, setMenu] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  const refreshLook = useCallback(async () => {
    const l = await api<Look>(`/v1/companies/${companyId}/settings/look`);
    setLook(l);
    applyLook(l);
  }, [companyId]);

  useEffect(() => {
    Promise.all([api<Me>('/v1/me'), api<Look>(`/v1/companies/${companyId}/settings/look`), api<{ permissions: string[] }>(`/v1/companies/${companyId}/access`),
      // Someone linked to an employee record sees People for their own record, whatever their role.
      api<{ linked: boolean }>(`/v1/companies/${companyId}/people/me/linked`).catch(() => ({ linked: false }))])
      .then(([m, l, a, own]) => {
        if (!m.companies.some((c) => c.id === companyId)) return router.replace('/');
        setMe(m);
        setLook(l);
        applyLook(l);
        setPerms(new Set([...a.permissions, ...(own.linked ? ['people:me'] : [])]));
      })
      .catch((err) => router.replace(signInRedirect(err) ?? '/sign-in'));
  }, [companyId, router]);

  // A table wider than its card scrolls sideways instead of being cut off (globals.css, .table-wrap).
  useEffect(() => watchWideTables(document.body), []);

  // Signed out in another tab: this one is signed out too, so leave rather than show stale data.
  useEffect(() => onSessionEnd((why, elsewhere) => {
    if (why === 'signed-out' && elsewhere) window.location.replace('/sign-in');
  }), []);

  useEffect(() => setMenu(false), [pathname]);
  useEffect(() => {
    if (!menu) return;
    const close = (e: MouseEvent) => menuRef.current && !menuRef.current.contains(e.target as Node) && setMenu(false);
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && setMenu(false);
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', esc);
    return () => {
      document.removeEventListener('mousedown', close);
      document.removeEventListener('keydown', esc);
    };
  }, [menu]);

  if (!me || !look) return <div className="page muted" aria-busy>Loading…</div>;
  const company = me.companies.find((c) => c.id === companyId)!;
  const base = `/c/${companyId}`;
  const can = (p: string) => perms.has(p) || perms.has(`${p.split(':')[0]}:admin`);
  const logoUrl = look.hasLogo ? `/v1/companies/${companyId}/logo?v=${look.logoVersion ?? ''}` : null;

  const items = [
    { href: base, label: 'Home', icon: Home, exact: true, show: true },
    { href: `${base}/invoices`, label: 'Sales', icon: FileText, show: can('invoices:view'), also: [`${base}/quotes`, `${base}/credit-notes`, `${base}/money-in`] },
    { href: `${base}/spend`, label: 'Spend', icon: Receipt, show: can('bills:view') },
    { href: `${base}/clients`, label: 'Clients', icon: Users, show: can('clients:view') },
    { href: `${base}/people`, label: 'People', icon: Contact, show: can('hr:view') || can('payroll:view') || can('people:me') },
    { href: `${base}/pipeline`, label: 'Pipeline', icon: SquareKanban, show: can('crm:view') },
    { href: `${base}/projects`, label: 'Projects', icon: FolderKanban, show: can('projects:view'), also: [`${base}/tasks`, `${base}/timesheet`] },
    { href: `${base}/reports`, label: 'Reports', icon: BarChart3, show: can('reports:view') },
  ];

  async function signOut() {
    // Tell the server first, once more if that fails. If it still can't be reached, the session
    // stays good on the server until it runs out, so the sign-in page says so (Fable PR 19, N5).
    const logout = () => api('/v1/auth/logout', { method: 'POST', body: {} }).then(() => true, () => false);
    const ended = (await logout()) || (await logout());
    // Unfinished drafts and the command bar's recents are kept on this device only, and the command
    // bar's lists in memory: a shared computer keeps none of it after sign-out, in any tab. Then a
    // full page load, so nothing from this session stays in the tab's memory either.
    endSession('signed-out');
    window.location.replace(ended ? '/sign-in' : '/sign-in?signedOut=unconfirmed');
  }

  return (
    <Ctx.Provider value={{ me, companyId, companyName: company.legalName, look, permissions: perms, can, refreshLook, logoUrl }}>
      <div className="shell">
        <nav className="rail" aria-label="Main">
          {logoUrl ? (
            <img className="rail-logo" src={logoUrl} alt={company.legalName} />
          ) : (
            <div className="rail-initials" style={{ background: look.primaryColor }} aria-label={company.legalName}>{initials(company.legalName)}</div>
          )}
          <RailDock path={pathname}>
            {items.filter((i) => i.show).map((i) => {
              const under = (h: string) => pathname === h || pathname.startsWith(`${h}/`);
              const active = i.exact ? pathname === i.href : under(i.href) || ('also' in i && (i.also as string[]).some(under));
              const Icon = i.icon;
              return (
                <Link key={i.href} href={i.href} className="rail-item dock-item" aria-label={i.label} aria-current={active ? 'page' : undefined}>
                  <span className="dock-icon"><Icon size={20} strokeWidth={1.7} aria-hidden /></span>
                  <span className="dock-label" aria-hidden>{i.label}</span>
                  <span className="tip">{i.label}</span>
                </Link>
              );
            })}
          </RailDock>
          <div className="rail-foot">
          <button className="rail-item rail-button" aria-label="Search and go to" aria-keyshortcuts="Meta+K Control+K" onClick={openCommandBar}>
            <Search size={20} strokeWidth={1.7} aria-hidden />
            <span className="tip">Search and go to · <SearchKeys /></span>
          </button>
          <ThemeSwitch />
          <Link href={`${base}/settings`} className="rail-item" aria-label="Settings" aria-current={pathname.startsWith(`${base}/settings`) ? 'page' : undefined}>
            <Settings size={20} strokeWidth={1.7} aria-hidden />
            <span className="tip">Settings</span>
          </Link>
          <div ref={menuRef} style={{ position: 'relative' }}>
            <button className="avatar" aria-label="Your account" aria-expanded={menu} onClick={() => setMenu((m) => !m)}>
              {initials(me.name)}
            </button>
            {menu && (
              <div className="menu" role="menu">
                <div style={{ padding: '8px 10px 10px' }}>
                  <div style={{ fontWeight: 600 }}>{me.name}</div>
                  <div className="small muted">{me.email}</div>
                </div>
                {me.companies.length > 1 && (
                  <>
                    <div className="small muted" style={{ padding: '8px 10px 2px' }}>Companies</div>
                    {me.companies.map((co) => (
                      <Link key={co.id} role="menuitem" href={`/c/${co.id}`}>
                        <Building2 size={16} aria-hidden /> <span style={{ flex: 1 }}>{co.legalName}</span>
                        {co.id === companyId && <Check size={15} aria-hidden />}
                      </Link>
                    ))}
                    <div style={{ height: 1, background: 'var(--line)', margin: '6px 4px' }} />
                  </>
                )}
                <Link role="menuitem" href={`${base}/claims`}><HandCoins size={16} aria-hidden /> My claims</Link>
                <Link role="menuitem" href={`${base}/settings/security`}><ShieldCheck size={16} aria-hidden /> Sign-in and security</Link>
                <button role="menuitem" onClick={signOut}><LogOut size={16} aria-hidden /> Sign out</button>
                <div className="menu-axyon"><AxyonLogo kind="symbol" height={16} alt="" /> Axyon by RADD</div>
              </div>
            )}
          </div>
          {/* The system's own signature: quiet under the company's logo and menu, full colour on hover. */}
          <span className="rail-axyon" tabIndex={0} aria-label="Axyon by RADD">
            <AxyonLogo kind="symbol" height={16} alt="" />
            <span className="tip">Axyon · by RADD</span>
          </span>
          </div>
        </nav>
        <BrandBackdrop look={look} companyId={companyId} />
        <CommandBar />
        {/* Moving between pages: the old page fades and the new one rises 8px into place (160ms).
            The rail stays still as the anchor. Same-page changes (sorting, picks) never animate here. */}
        <div className="shell-main">
          <ViewTransition key={pathname} enter="page-in" exit="page-out" default="none">
            <div>{children}</div>
          </ViewTransition>
        </div>
      </div>
    </Ctx.Provider>
  );
}

/**
 * The main menu, centred on the screen in the rail. With a mouse, icons near the pointer grow
 * like the macOS Dock: 1 + 0.45 x cos^2 of the distance (out to 120px) from each icon's resting
 * centre, so the menu never chases the pointer. Each frame eases 28% of the way to its target,
 * written straight to the elements (no re-render). The nearest icon shows its name underneath;
 * a small pill on the rail's edge marks the page you're on. Keyboard focus grows the focused
 * icon and Up/Down move between them. Off for touch, narrow screens and reduced motion, where
 * the plain tooltip remains.
 */
function RailDock({ children, path }: { children: React.ReactNode; path: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const pill = useRef<HTMLSpanElement>(null);
  const on = useRef(false);
  const state = useRef({ target: [] as number[], now: [] as number[], near: -1, frame: 0 });
  const PITCH = 52; // resting slot (48) + gap (4)
  const RANGE = 120;

  const placePill = useCallback(() => {
    const box = ref.current;
    const p = pill.current;
    if (!box || !p) return;
    const active = box.querySelector<HTMLElement>('.dock-item[aria-current="page"] .dock-icon');
    if (!active) {
      p.style.opacity = '0';
      return;
    }
    const top = active.getBoundingClientRect().top - box.getBoundingClientRect().top + active.offsetHeight / 2 - 9;
    p.style.opacity = '1';
    p.style.transform = `translateY(${top.toFixed(1)}px)`;
  }, []);

  const tick = useCallback(() => {
    const box = ref.current;
    const st = state.current;
    if (!box) return;
    const els = Array.from(box.querySelectorAll<HTMLElement>('.dock-item'));
    let moving = false;
    els.forEach((el, i) => {
      const target = st.target[i] ?? 1;
      const cur = st.now[i] ?? 1;
      const next = Math.abs(target - cur) < 0.002 ? target : cur + (target - cur) * 0.28;
      if (next !== target) moving = true;
      st.now[i] = next;
      el.style.setProperty('--s', next.toFixed(4));
      const label = i === st.near ? Math.min(1, Math.max(0, (next - 1.15) / 0.15)) : 0;
      el.style.setProperty('--l', label.toFixed(3));
      el.toggleAttribute('data-near', i === st.near && label > 0.05);
    });
    placePill();
    st.frame = moving ? requestAnimationFrame(tick) : 0;
  }, [placePill]);

  const aim = useCallback((pointer: number | null, peak = 0.45) => {
    const box = ref.current;
    if (!box) return;
    const n = box.querySelectorAll('.dock-item').length;
    const mid = (n - 1) / 2;
    const st = state.current;
    let best = -1;
    let bestScale = 1;
    for (let i = 0; i < n; i++) {
      let sc = 1;
      if (pointer !== null) {
        const d = Math.min(Math.abs(pointer - (i - mid) * PITCH), RANGE);
        sc = 1 + peak * Math.cos((d / RANGE) * (Math.PI / 2)) ** 2;
      }
      st.target[i] = sc;
      if (sc > bestScale) {
        bestScale = sc;
        best = i;
      }
    }
    st.near = best;
    if (!st.frame) st.frame = requestAnimationFrame(tick);
  }, [tick]);

  useEffect(() => {
    const calm = window.matchMedia('(prefers-reduced-motion: reduce)');
    const mouse = window.matchMedia('(min-width: 901px) and (hover: hover) and (pointer: fine)');
    const update = () => {
      on.current = !calm.matches && mouse.matches;
      ref.current?.toggleAttribute('data-dock', on.current);
    };
    update();
    calm.addEventListener('change', update);
    mouse.addEventListener('change', update);
    window.addEventListener('resize', placePill);
    return () => {
      calm.removeEventListener('change', update);
      mouse.removeEventListener('change', update);
      window.removeEventListener('resize', placePill);
      cancelAnimationFrame(state.current.frame);
    };
  }, [placePill]);
  // The pill slides to the new page's icon.
  useEffect(() => placePill(), [path, placePill]);

  const offsetOf = (el: Element) => {
    const box = ref.current!;
    const items = Array.from(box.querySelectorAll('.dock-item'));
    const i = items.indexOf(el.closest('.dock-item')!);
    return (i - (items.length - 1) / 2) * PITCH;
  };
  return (
    <div
      ref={ref}
      className="rail-dock"
      onPointerMove={(e) => {
        if (!on.current || e.pointerType !== 'mouse') return;
        const r = ref.current!.getBoundingClientRect();
        aim(e.clientY - (r.top + r.height / 2));
      }}
      onPointerLeave={() => on.current && aim(null)}
      onFocus={(e) => on.current && e.target.matches(':focus-visible') && aim(offsetOf(e.target), 0.25)}
      onBlur={() => on.current && aim(null)}
      onKeyDown={(e) => {
        if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
        const items = Array.from(ref.current!.querySelectorAll<HTMLElement>('.dock-item'));
        const i = items.indexOf(document.activeElement as HTMLElement);
        if (i < 0) return;
        e.preventDefault();
        items[(i + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length]!.focus();
      }}
    >
      <span ref={pill} className="rail-pill" aria-hidden />
      {children}
    </div>
  );
}

/** "⌘K" on a Mac, "Ctrl K" elsewhere: worked out in the browser, after the first render. */
function SearchKeys() {
  const [keys, setKeys] = useState('');
  useEffect(() => setKeys(commandBarShortcut()), []);
  return <>{keys}</>;
}

/** The company's pattern or picture, faint behind the top of every page. Never printed. */
function BrandBackdrop({ look, companyId }: { look: Look; companyId: string }) {
  if (look.pattern === 'none' || (look.pattern === 'image' && !look.hasBackground)) return null;
  const style: React.CSSProperties = { opacity: look.patternStrength / 100 };
  if (look.pattern === 'image') style.backgroundImage = `url("/v1/companies/${companyId}/background?v=${encodeURIComponent(look.backgroundVersion ?? '')}")`;
  return <div className={`brand-backdrop ${look.pattern}`} style={style} aria-hidden />;
}
