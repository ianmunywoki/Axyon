'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { PageGate } from '@/components/PageGate';
import { useCompany } from '@/components/Shell';
import { canOpen } from '@/lib/access';
import type { Currency } from '@/lib/currencies';
import { useApi } from '@/lib/useApi';

/**
 * Settings, grouped the way people look for them. Only sections that work today are listed;
 * the rest (team and roles, plan and billing, payment methods, payroll, integrations…)
 * appear as each feature ships.
 */
export default function SettingsLayout({ children }: { children: React.ReactNode }) {
  const { companyId, can } = useCompany();
  const pathname = usePathname();
  const base = `/c/${companyId}/settings`;
  const admin = can('settings:edit');
  // The owner always sees Currencies, to switch dollars on. Anyone else only where dollars are used.
  const owner = can('roles:edit');
  const { data: currencies } = useApi<{ items: Currency[] }>(!owner && canOpen('settingsCurrencies', can) ? `/v1/companies/${companyId}/currencies` : null);
  const groups = [
    {
      title: 'You',
      items: [
        { href: `${base}/security`, label: 'Sign-in and security', meta: '2-step on' },
        { href: `${base}/keyboard`, label: 'Keyboard shortcuts', meta: '' },
      ],
    },
    {
      title: 'Company',
      items: [
        { href: `${base}/company`, label: 'Company details and tax', meta: '' },
        { href: `${base}/look`, label: 'Company look', meta: '' },
        ...(can('users:view') ? [{ href: `${base}/people`, label: 'People', meta: '' }] : []),
        ...(can('roles:edit') ? [{ href: `${base}/roles`, label: 'Roles', meta: '' }] : []),
        ...(canOpen('settingsLimits', can) ? [{ href: `${base}/limits`, label: 'Approval limits', meta: '' }] : []),
        // The mail server Axyon sends through: the company's owner alone.
        ...(canOpen('settingsEmail', can) ? [{ href: `${base}/email`, label: 'Email', meta: '' }] : []),
        ...(canOpen('settingsDesk', can) ? [{ href: `${base}/help-desk`, label: 'Help desk', meta: '' }] : []),
        // "When this happens, tell these people": whoever may make rules or see them.
        ...(canOpen('settingsRules', can) ? [{ href: `${base}/rules`, label: 'Rules', meta: '' }] : []),
        ...(canOpen('settingsAgents', can) ? [{ href: `${base}/agents`, label: 'AI agents', meta: '' }] : []),
        // Clients, unpaid invoices and opening balances from earlier records: owner and settings admins only.
        ...(admin ? [{ href: `${base}/import`, label: 'Bring in data', meta: '' }] : []),
      ],
    },
    { title: 'Documents', items: [{ href: `${base}/letterhead`, label: 'Letterhead', meta: '' }] },
    {
      title: 'Money',
      items: [
        ...(canOpen('settingsMoneyAccounts', can) ? [{ href: `${base}/money-accounts`, label: 'Money accounts', meta: '' }] : []),
        { href: `${base}/payments`, label: 'Online payments', meta: '' },
        ...(owner || currencies?.items.some((c) => c.used) ? [{ href: `${base}/currencies`, label: 'Currencies', meta: '' }] : []),
        // The eTIMS connection to KRA: the company's owner alone.
        ...(canOpen('settingsEtims', can) ? [{ href: `${base}/etims`, label: 'eTIMS (KRA)', meta: '' }] : []),
      ],
    },
  ];
  return (
    <div className="settings">
      <nav className="settings-nav" aria-label="Settings">
        <div className="title" style={{ fontSize: 24, lineHeight: '30px', padding: '0 10px 6px' }}>Settings</div>
        {groups.map((g) => (
          <div key={g.title} style={{ display: 'contents' }}>
            <div className="group">{g.title}</div>
            {g.items.map((i) => (
              <Link key={i.href} href={i.href} aria-current={pathname === i.href ? 'page' : undefined}>
                <span>{i.label}</span>
                {i.meta && <span className="meta">{i.meta}</span>}
              </Link>
            ))}
          </div>
        ))}
        {!admin && <p className="small muted" style={{ padding: '16px 10px' }}>Company settings can be changed by your company’s owners and admins. The brand is looked after by the owner and their brand manager.</p>}
      </nav>
      <div style={{ minWidth: 0 }}><PageGate>{children}</PageGate></div>
    </div>
  );
}
