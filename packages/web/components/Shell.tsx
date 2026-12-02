'use client';

import { BarChart3, Building2, Check, FileText, Home, LogOut, Receipt, Settings, ShieldCheck, Users } from 'lucide-react';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { api, signInRedirect, type Look, type Me } from '@/lib/api';
import { initials, lookVars } from '@/lib/brand';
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
    Promise.all([api<Me>('/v1/me'), api<Look>(`/v1/companies/${companyId}/settings/look`), api<{ permissions: string[] }>(`/v1/companies/${companyId}/access`)])
      .then(([m, l, a]) => {
        if (!m.companies.some((c) => c.id === companyId)) return router.replace('/');
        setMe(m);
        setLook(l);
        applyLook(l);
        setPerms(new Set(a.permissions));
      })
      .catch((err) => router.replace(signInRedirect(err) ?? '/sign-in'));
  }, [companyId, router]);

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
    { href: `${base}/invoices`, label: 'Sales', icon: FileText, show: can('invoices:view'), also: [`${base}/quotes`, `${base}/credit-notes`] },
    { href: `${base}/spend`, label: 'Spend', icon: Receipt, show: can('bills:view') },
    { href: `${base}/clients`, label: 'Clients', icon: Users, show: can('clients:view') },
    { href: `${base}/reports`, label: 'Reports', icon: BarChart3, show: can('reports:view') },
  ];

  async function signOut() {
    // Unfinished drafts are kept on this device only; a shared computer should not keep them after sign-out.
    try {
      for (const k of Object.keys(localStorage)) if (k.startsWith('axyon.draft.')) localStorage.removeItem(k);
    } catch {
      /* storage blocked */
    }
    await api('/v1/auth/logout', { method: 'POST', body: {} }).catch(() => undefined);
    router.replace('/sign-in');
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
          {items.filter((i) => i.show).map((i) => {
            const under = (h: string) => pathname === h || pathname.startsWith(`${h}/`);
            const active = i.exact ? pathname === i.href : under(i.href) || ('also' in i && (i.also as string[]).some(under));
            const Icon = i.icon;
            return (
              <Link key={i.href} href={i.href} className="rail-item" aria-label={i.label} aria-current={active ? 'page' : undefined}>
                <Icon size={20} strokeWidth={1.7} aria-hidden />
                <span className="tip">{i.label}</span>
              </Link>
            );
          })}
          <div className="spacer" />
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
                <Link role="menuitem" href={`${base}/settings/security`}><ShieldCheck size={16} aria-hidden /> Sign-in and security</Link>
                <button role="menuitem" onClick={signOut}><LogOut size={16} aria-hidden /> Sign out</button>
              </div>
            )}
          </div>
        </nav>
        <BrandBackdrop look={look} companyId={companyId} />
        <div className="shell-main">{children}</div>
      </div>
    </Ctx.Provider>
  );
}

/** The company's pattern or picture, faint behind the top of every page. Never printed. */
function BrandBackdrop({ look, companyId }: { look: Look; companyId: string }) {
  if (look.pattern === 'none' || (look.pattern === 'image' && !look.hasBackground)) return null;
  const style: React.CSSProperties = { opacity: look.patternStrength / 100 };
  if (look.pattern === 'image') style.backgroundImage = `url("/v1/companies/${companyId}/background?v=${encodeURIComponent(look.backgroundVersion ?? '')}")`;
  return <div className={`brand-backdrop ${look.pattern}`} style={style} aria-hidden />;
}
