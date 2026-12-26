'use client';

import { Armchair, BarChart3, Building2, Check, Contact, Files, FileText, FolderKanban, HandCoins, Home, LifeBuoy, LogOut, Package, Receipt, Search, Settings, ShieldCheck, SquareKanban, Users } from 'lucide-react';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { createContext, useCallback, useContext, useEffect, useRef, useState, ViewTransition } from 'react';
import { canOpen, railItems, type RailKey } from '@/lib/access';
import { api, signInRedirect, type Look, type Me } from '@/lib/api';
import { initials, lookVars } from '@/lib/brand';
import { DOCK_FOCUS_PEAK, dockTargets, fitPeak, labelOpacity, restHeight, restOffsets, type DockAnchor } from '@/lib/dock';
import { visit } from '@/lib/trail';
import { AxyonLogo } from './AxyonLogo';
import { AxyonMark } from './AxyonMark';
import { endSession, onSessionEnd } from '@/lib/session';
import { watchWideTables } from '@/lib/wideTables';
import { ClosedBar } from './ClosedBar';
import { CommandBar, commandBarShortcut, openCommandBar } from './CommandBar';
import { PageGate } from './PageGate';
import { PageSkeleton } from './Skeleton';
import { ThemeSwitch } from './ThemeSwitch';

interface CompanyCtx {
  me: Me;
  companyId: string;
  companyName: string;
  look: Look;
  permissions: Set<string>;
  /** Whether the company sells or holds goods: without it nobody has stock or purchase orders. */
  holdsGoods: boolean;
  /** Company details say it is registered for VAT: without it nothing it sells carries VAT. */
  vatRegistered: boolean;
  /** The company's subscription is closed: the API refuses new work. */
  closed: boolean;
  /** Company details were saved: the forms follow at once, without loading the app again. */
  setVatRegistered: (registered: boolean) => void;
  can: (perm: string) => boolean;
  refreshLook: () => Promise<void>;
  logoUrl: string | null;
}

const RAIL_ICONS: Record<RailKey, typeof Home> = {
  home: Home, sales: FileText, spend: Receipt, stock: Package, clients: Users, desk: LifeBuoy, people: Contact, pipeline: SquareKanban, projects: FolderKanban, assets: Armchair, documents: Files, reports: BarChart3,
};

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
  const [holdsGoods, setHoldsGoods] = useState(false);
  const [vatRegistered, setVatRegistered] = useState(false);
  const [closed, setClosed] = useState(false);
  const [menu, setMenu] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  const refreshLook = useCallback(async () => {
    const l = await api<Look>(`/v1/companies/${companyId}/settings/look`);
    setLook(l);
    applyLook(l);
  }, [companyId]);

  useEffect(() => {
    Promise.all([api<Me>('/v1/me'), api<Look>(`/v1/companies/${companyId}/settings/look`), api<{ permissions: string[]; holdsGoods: boolean; vatRegistered: boolean; closed: boolean }>(`/v1/companies/${companyId}/access`),
      // Someone linked to an employee record sees People for their own record, whatever their role.
      api<{ linked: boolean }>(`/v1/companies/${companyId}/people/me/linked`).catch(() => ({ linked: false })),
      // Someone with a request of their own sees it, whatever their role.
      api<{ any: boolean }>(`/v1/companies/${companyId}/desk/mine`).catch(() => ({ any: false }))])
      .then(([m, l, a, own, desk]) => {
        if (!m.companies.some((c) => c.id === companyId)) return router.replace('/');
        setMe(m);
        setLook(l);
        applyLook(l);
        setHoldsGoods(a.holdsGoods);
        setVatRegistered(a.vatRegistered);
        setClosed(a.closed);
        setPerms(new Set([...a.permissions, ...(own.linked ? ['people:me'] : []), ...(desk.any ? ['desk:see'] : [])]));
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
  // The way back for detail pages (lib/trail.ts).
  useEffect(() => visit(pathname), [pathname]);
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

  if (!me || !look) return <ShellSkeleton />;
  const company = me.companies.find((c) => c.id === companyId)!;
  const base = `/c/${companyId}`;
  const can = (p: string) => perms.has(p) || perms.has(`${p.split(':')[0]}:admin`);
  const logoUrl = look.hasLogo ? `/v1/companies/${companyId}/logo?v=${look.logoVersion ?? ''}` : null;

  // Who sees which item, and where it goes, is decided in lib/access.ts (checked against the API by
  // the access matrix test). Each item lands on the first page under it this person may open.
  const items = railItems(can).map((i) => ({
    href: `${base}${i.path}`,
    label: i.label,
    icon: RAIL_ICONS[i.key],
    exact: i.exact,
    show: true,
    also: i.also.map((p) => `${base}${p}`),
  }));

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
    <Ctx.Provider value={{ me, companyId, companyName: company.legalName, look, permissions: perms, holdsGoods, vatRegistered, setVatRegistered, closed, can, refreshLook, logoUrl }}>
      <div className="shell" data-backdrop={hasBackdrop(look) ? look.pattern : undefined}>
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
          {/* Search, appearance, settings and your account grow like the menu above; Axyon's mark under them never does. */}
          <div className="rail-foot">
            <RailDock path={pathname} anchor="end">
              <button className="rail-item rail-button dock-item" aria-label="Search and go to" aria-keyshortcuts="Meta+K Control+K" onClick={openCommandBar}>
                <span className="dock-icon"><Search size={20} strokeWidth={1.7} aria-hidden /></span>
                <span className="dock-label" aria-hidden>Search</span>
                <span className="tip">Search and go to · <SearchKeys /></span>
              </button>
              <ThemeSwitch />
              <Link href={`${base}/settings`} className="rail-item dock-item" aria-label="Settings" aria-current={pathname.startsWith(`${base}/settings`) ? 'page' : undefined}>
                <span className="dock-icon"><Settings size={20} strokeWidth={1.7} aria-hidden /></span>
                <span className="dock-label" aria-hidden>Settings</span>
                <span className="tip">Settings</span>
              </Link>
              <div ref={menuRef} className="dock-slot">
                <button className="rail-item rail-button dock-item dock-avatar" aria-label="Your account" aria-expanded={menu} onClick={() => setMenu((m) => !m)}>
                  <span className="dock-icon"><span className="avatar" aria-hidden>{initials(me.name)}</span></span>
                  <span className="dock-label" aria-hidden>Account</span>
                  {!menu && <span className="tip">{me.name}</span>}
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
            </RailDock>
            {/* The system's own signature: quiet under the company's logo and menu, full colour on hover. */}
            <AxyonMark shortcutsHref={`${base}/settings/keyboard`} />
          </div>
        </nav>
        <BrandBackdrop look={look} companyId={companyId} />
        <CommandBar />
        {/* Moving between pages: the old page fades and the new one rises 8px into place (160ms).
            The rail stays still as the anchor. Same-page changes (sorting, picks) never animate here. */}
        <div className="shell-main">
          {closed && <ClosedBar href={canOpen('settingsPlan', can) ? `${base}/settings/plan` : null} />}
          <ViewTransition key={pathname} enter="page-in" exit="page-out" default="none">
            <div>{pathname.startsWith(`${base}/settings`) ? children : <PageGate>{children}</PageGate>}</div>
          </ViewTransition>
        </div>
      </div>
    </Ctx.Provider>
  );
}

/**
 * A group of rail icons that grows like the macOS Dock under a mouse: 1 + 0.45 x cos^2 of the
 * distance (out to 120px) from each icon's resting centre (lib/dock.ts), so the menu never chases
 * the pointer. The main menu sits in the middle of the rail and grows from its centre; the group at
 * the foot grows upwards from its bottom edge, over Axyon's mark, which stays still. Each frame eases
 * 28% of the way to its target, written straight to the elements (no re-render). The nearest icon
 * shows its name underneath; a small pill on the rail's edge marks the page you're on. Keyboard focus
 * grows the focused icon and Up/Down move between them. Off for touch, narrow or short screens and
 * reduced motion, where the plain tooltip remains.
 */
function RailDock({ children, path, anchor = 'centre' }: { children: React.ReactNode; path: string; anchor?: DockAnchor }) {
  const ref = useRef<HTMLDivElement>(null);
  const pill = useRef<HTMLSpanElement>(null);
  const on = useRef(false);
  const peak = useRef(0);
  const state = useRef({ target: [] as number[], now: [] as number[], near: -1, frame: 0 });

  const items = () => Array.from(ref.current?.querySelectorAll<HTMLElement>('.dock-item') ?? []);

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
    const st = state.current;
    let moving = false;
    items().forEach((el, i) => {
      const target = st.target[i] ?? 1;
      const cur = st.now[i] ?? 1;
      const next = Math.abs(target - cur) < 0.002 ? target : cur + (target - cur) * 0.28;
      if (next !== target) moving = true;
      st.now[i] = next;
      el.style.setProperty('--s', next.toFixed(4));
      const label = i === st.near ? labelOpacity(next) : 0;
      el.style.setProperty('--l', label.toFixed(3));
      el.toggleAttribute('data-near', i === st.near && label > 0.05);
    });
    placePill();
    st.frame = moving ? requestAnimationFrame(tick) : 0;
  }, [placePill]);

  /** Aim at a pointer `pointer` px from the group's anchor (its centre, or its bottom edge); null to rest. */
  const aim = useCallback((pointer: number | null, focus = false) => {
    const st = state.current;
    const { scales, near } = dockTargets(pointer, restOffsets(items().length, anchor), focus ? Math.min(peak.current, DOCK_FOCUS_PEAK) : peak.current);
    st.target = scales;
    st.near = near;
    if (!st.frame) st.frame = requestAnimationFrame(tick);
  }, [anchor, tick]);

  useEffect(() => {
    const calm = window.matchMedia('(prefers-reduced-motion: reduce)');
    const mouse = window.matchMedia('(min-width: 901px) and (min-height: 700px) and (hover: hover) and (pointer: fine)');
    const update = () => {
      const rail = ref.current?.closest<HTMLElement>('.rail');
      peak.current = rail ? fitPeak(railFree(rail)) : 0;
      on.current = !calm.matches && mouse.matches && peak.current > 0;
      ref.current?.toggleAttribute('data-dock', on.current);
      if (!on.current) aim(null);
    };
    const resize = () => {
      update();
      placePill();
    };
    update();
    calm.addEventListener('change', update);
    mouse.addEventListener('change', update);
    window.addEventListener('resize', resize);
    const st = state.current;
    return () => {
      calm.removeEventListener('change', update);
      mouse.removeEventListener('change', update);
      window.removeEventListener('resize', resize);
      cancelAnimationFrame(st.frame);
    };
  }, [aim, placePill]);
  // The pill slides to the new page's icon.
  useEffect(() => placePill(), [path, placePill]);

  const anchorY = () => {
    const r = ref.current!.getBoundingClientRect();
    return anchor === 'centre' ? r.top + r.height / 2 : r.bottom;
  };
  const offsetOf = (el: Element) => {
    const all = items();
    const i = all.indexOf(el.closest('.dock-item') as HTMLElement);
    return i < 0 ? null : restOffsets(all.length, anchor)[i]!;
  };
  // A menu opened from an icon (appearance, your account) belongs to the group but is not part of the Dock.
  const inMenu = (t: EventTarget) => t instanceof Element && !!t.closest('.menu');
  return (
    <div
      ref={ref}
      className={`rail-dock rail-dock-${anchor}`}
      onPointerMove={(e) => {
        if (!on.current || e.pointerType !== 'mouse') return;
        if (inMenu(e.target)) return aim(null);
        aim(e.clientY - anchorY());
      }}
      onPointerLeave={() => on.current && aim(null)}
      onFocus={(e) => {
        if (!on.current || inMenu(e.target) || !e.target.matches(':focus-visible')) return;
        const at = offsetOf(e.target);
        if (at !== null) aim(at, true);
      }}
      onBlur={() => on.current && aim(null)}
      onKeyDown={(e) => {
        if ((e.key !== 'ArrowDown' && e.key !== 'ArrowUp') || inMenu(e.target)) return;
        const all = items();
        const i = all.indexOf(document.activeElement as HTMLElement);
        if (i < 0) return;
        e.preventDefault();
        all[(i + (e.key === 'ArrowDown' ? 1 : all.length - 1)) % all.length]!.focus();
      }}
    >
      <span ref={pill} className="rail-pill" aria-hidden />
      {children}
    </div>
  );
}

/** Space (px) the rail has to spare with every icon at rest: what its icons may grow into. */
function railFree(rail: HTMLElement): number {
  const px = (v: string) => parseFloat(v) || 0;
  const cs = getComputedStyle(rail);
  const kids = Array.from(rail.children) as HTMLElement[];
  let used = px(cs.paddingTop) + px(cs.paddingBottom) + Math.max(0, kids.length - 1) * px(cs.rowGap);
  for (const kid of kids) {
    const k = getComputedStyle(kid);
    used += kid.getBoundingClientRect().height + px(k.marginTop) + px(k.marginBottom);
    // A group that is growing right now counts at its resting height.
    const docks = kid.matches('.rail-dock') ? [kid] : Array.from(kid.querySelectorAll<HTMLElement>('.rail-dock'));
    for (const d of docks) used -= d.getBoundingClientRect().height - restHeight(d.querySelectorAll('.dock-item').length);
  }
  return rail.clientHeight - used;
}

/** "⌘K" on a Mac, "Ctrl K" elsewhere: worked out in the browser, after the first render. */
function SearchKeys() {
  const [keys, setKeys] = useState('');
  useEffect(() => setKeys(commandBarShortcut()), []);
  return <>{keys}</>;
}

/** Whether the company's pattern or picture shows behind the pages (controls and words then get surfaces). */
const hasBackdrop = (look: Look) => look.pattern !== 'none' && (look.pattern !== 'image' || look.hasBackground);

/** The company's pattern or picture, faint behind the top of every page. Never printed. */
function BrandBackdrop({ look, companyId }: { look: Look; companyId: string }) {
  if (!hasBackdrop(look)) return null;
  const style: React.CSSProperties = { opacity: look.patternStrength / 100 };
  if (look.pattern === 'image') style.backgroundImage = `url("/v1/companies/${companyId}/background?v=${encodeURIComponent(look.backgroundVersion ?? '')}")`;
  return <div className={`brand-backdrop ${look.pattern}`} style={style} aria-hidden />;
}

/** While the company and your access load: the rail and a page in outline, not a blank screen. */
function ShellSkeleton() {
  return (
    <div className="shell">
      <div className="rail rail-skeleton" aria-hidden>
        <span className="sk sk-logo" />
      </div>
      <div className="shell-main"><PageSkeleton /></div>
    </div>
  );
}
