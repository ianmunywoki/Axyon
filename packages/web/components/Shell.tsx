'use client';

import { BarChart3, Briefcase, FileText, FolderKanban, LogOut, Menu, Scale, Search, Users, Wrench } from 'lucide-react';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { createContext, useContext, useEffect, useState } from 'react';
import { api, signInRedirect, type Me } from '@/lib/api';

const MeContext = createContext<Me | null>(null);
export const useMe = () => useContext(MeContext);

type Item = { label: string; href?: string; icon: React.ComponentType<{ size?: number }> };
const NAV: { title: string; items: Item[] }[] = [
  { title: 'CRM', items: [{ label: 'Customers', icon: Users }] },
  { title: 'Sales', items: [{ label: 'Quotes', icon: Briefcase }] },
  { title: 'Delivery', items: [{ label: 'Projects', icon: FolderKanban }] },
  {
    title: 'Finance',
    items: [
      { label: 'Invoices', href: 'invoices', icon: FileText },
      { label: 'Trial balance', href: 'reports/trial-balance', icon: Scale },
    ],
  },
  { title: 'Operations', items: [{ label: 'Service desk', icon: Wrench }] },
  { title: 'Intelligence', items: [{ label: 'Reports', icon: BarChart3 }] },
];

export function Shell({ companyId, children }: { companyId: string; children: React.ReactNode }) {
  const router = useRouter();
  const pathname = usePathname();
  const [me, setMe] = useState<Me | null>(null);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    api<Me>('/v1/me')
      .then((m) => {
        if (!m.companies.some((c) => c.id === companyId)) return router.replace('/');
        setMe(m);
      })
      .catch((err) => router.replace(signInRedirect(err) ?? '/sign-in'));
  }, [companyId, router]);

  useEffect(() => setOpen(false), [pathname]);

  if (!me) return <div className="page muted" aria-busy>Loading…</div>;
  const company = me.companies.find((c) => c.id === companyId);
  const base = `/c/${companyId}`;

  async function signOut() {
    await api('/v1/auth/logout', { method: 'POST', body: {} }).catch(() => undefined);
    router.replace('/sign-in');
  }

  return (
    <MeContext.Provider value={me}>
      <div className="shell">
        <nav className="sidebar" data-open={open} aria-label="Main">
          <div className="wordmark">
            <span className="wordmark-mark" aria-hidden />
            Axyon
          </div>
          <div className="company">
            <div className="small muted">Company</div>
            <div style={{ fontWeight: 500 }}>{company?.legalName}</div>
          </div>
          {NAV.map((group) => (
            <div className="nav-group" key={group.title}>
              <div className="nav-title">{group.title}</div>
              {group.items.map((item) => {
                const Icon = item.icon;
                if (!item.href) {
                  return (
                    <span className="nav-item" aria-disabled="true" key={item.label}>
                      <Icon size={20} /> {item.label} <span className="soon">Soon</span>
                    </span>
                  );
                }
                const href = `${base}/${item.href}`;
                const active = pathname === href || pathname.startsWith(`${href}/`);
                return (
                  <Link className="nav-item" href={href} key={item.label} aria-current={active ? 'page' : undefined}>
                    <Icon size={20} /> {item.label}
                  </Link>
                );
              })}
            </div>
          ))}
          <div className="sidebar-foot">
            <div className="small muted" style={{ padding: '0 var(--space-2)' }}>{me.name} · {me.email}</div>
            <button className="nav-item btn-ghost" style={{ border: 0, background: 'none', font: 'inherit', cursor: 'pointer' }} onClick={signOut}>
              <LogOut size={20} /> Sign out
            </button>
          </div>
        </nav>
        <div>
          <header className="topbar">
            <button className="btn btn-ghost menu-btn" aria-label="Open menu" onClick={() => setOpen((o) => !o)}>
              <Menu size={20} />
            </button>
            <div className="search" role="search" aria-label="Search (coming soon)">
              <Search size={16} aria-hidden /> Search Axyon <span className="kbd">⌘K</span>
            </div>
          </header>
          {children}
        </div>
      </div>
    </MeContext.Provider>
  );
}
