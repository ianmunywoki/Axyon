'use client';

import { Banknote, CalendarDays, UserRound, Users } from 'lucide-react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useCompany } from './Shell';

/** People: the team's records, their leave, payroll, and each person's own record. Each tab only for those who may open it. */
export function PeopleTabs({ companyId, linked }: { companyId: string; linked?: boolean }) {
  const path = usePathname();
  const { can } = useCompany();
  const base = `/c/${companyId}/people`;
  const tabs = [
    { href: base, label: 'Employees', icon: Users, show: can('hr:view'), on: path === base || (/\/people\/[^/]+$/.test(path) && !/\/people\/(leave|payroll|me)$/.test(path)) },
    { href: `${base}/leave`, label: 'Leave', icon: CalendarDays, show: can('hr:view'), on: path.startsWith(`${base}/leave`) },
    { href: `${base}/payroll`, label: 'Payroll', icon: Banknote, show: can('payroll:view'), on: path.startsWith(`${base}/payroll`) },
    { href: `${base}/me`, label: 'My record', icon: UserRound, show: linked !== false, on: path.startsWith(`${base}/me`) },
  ].filter((t) => t.show);
  if (tabs.length < 2) return null;
  return (
    <nav className="sales-tabs no-print" aria-label="People" style={{ '--tab-vt': 'tab-people' } as React.CSSProperties}>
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

/** A small status mark: colour means status only. */
export function Mark({ tone, children }: { tone: 'success' | 'warning' | 'neutral' | 'critical' | 'axis'; children: React.ReactNode }) {
  return <span className={`chip tone-${tone}`}><span className="dot" aria-hidden />{children}</span>;
}

/** Shown wherever a figure comes from the payroll rules while no accountant has reviewed them. */
export function DraftRulesNote({ note }: { note: string | null | undefined }) {
  if (!note) return null;
  return <p className="note note-warning no-print" role="note">{note}</p>;
}
