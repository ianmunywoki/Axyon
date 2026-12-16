'use client';

import { CalendarClock, FolderKanban, ListChecks } from 'lucide-react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useCompany } from '@/components/Shell';

/** Projects, your own tasks and your week of time. Everyone has the last two. */
export function ProjectTabs({ companyId }: { companyId: string }) {
  const path = usePathname();
  const { can } = useCompany();
  const base = `/c/${companyId}`;
  const tabs = [
    ...(can('projects:view') ? [{ href: `${base}/projects`, label: 'Projects', icon: FolderKanban, on: path.startsWith(`${base}/projects`) }] : []),
    { href: `${base}/tasks`, label: 'My tasks', icon: ListChecks, on: path.startsWith(`${base}/tasks`) },
    { href: `${base}/timesheet`, label: 'Timesheet', icon: CalendarClock, on: path.startsWith(`${base}/timesheet`) },
  ];
  return (
    <nav className="sales-tabs" aria-label="Projects" style={{ '--tab-vt': 'tab-projects' } as React.CSSProperties}>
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

export function Chip({ label, tone }: { label: string; tone: string }) {
  return (
    <span className={`chip tone-${tone} chip-land`}>
      <span className="dot" aria-hidden />
      {label}
    </span>
  );
}
