'use client';

import { Lock } from 'lucide-react';
import { useParams } from 'next/navigation';
import { DocumentTabs } from '@/components/DocumentTabs';
import { RecordFiles } from '@/components/RecordFiles';
import { useCompany } from '@/components/Shell';
import { canOpen } from '@/lib/access';

/** The company's own files, that belong to no one client or job: policies, certificates, templates. */
export default function LibraryPage() {
  const { companyId } = useParams<{ companyId: string }>();
  const { can } = useCompany();
  if (!canOpen('library', can)) {
    return (
      <main className="page page-narrow">
        <h1 className="title">Library</h1>
        <p className="note note-info" role="status" style={{ justifySelf: 'start' }}><Lock size={16} aria-hidden style={{ flex: 'none', marginTop: 2 }} /><span>Your role does not allow you to view documents. Ask your company admin.</span></p>
      </main>
    );
  }
  return (
    <main className="page">
      <DocumentTabs companyId={companyId} />
      <h1 className="title">Library</h1>
      <p className="lead">The company’s own files, that belong to no one client or job: policies, certificates, forms. Everyone who can open Documents sees them, so keep pay and personal papers out.</p>
      <RecordFiles companyId={companyId} on="library" id="" />
    </main>
  );
}
