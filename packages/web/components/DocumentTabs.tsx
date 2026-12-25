'use client';

import '@/app/documents.css';
import { Files, LayoutTemplate, Library, LockKeyhole } from 'lucide-react';
import { usePathname } from 'next/navigation';
import { canOpen } from '@/lib/access';
import { SectionTabs } from './SectionTabs';
import { useCompany } from './Shell';

/** Every file one can see, the company's own library, templates, and how long files are kept. */
export function DocumentTabs({ companyId }: { companyId: string }) {
  const path = usePathname();
  const { can } = useCompany();
  const base = `/c/${companyId}/documents`;
  const tabs = [
    { href: base, label: 'Files', icon: Files, on: path === base, show: canOpen('documents', can) },
    { href: `${base}/library`, label: 'Library', icon: Library, on: path.startsWith(`${base}/library`), show: canOpen('library', can) },
    { href: `${base}/templates`, label: 'Templates', icon: LayoutTemplate, on: path.startsWith(`${base}/templates`), show: canOpen('templates', can) },
    { href: `${base}/keeping`, label: 'Keeping', icon: LockKeyhole, on: path.startsWith(`${base}/keeping`), show: canOpen('keepingFiles', can) },
  ].filter((t) => t.show);
  return <SectionTabs name="Documents" tabs={tabs} />;
}
