'use client';

import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import '@/app/projects.css';
import { ProjectForm } from '@/components/ProjectForm';

export default function NewProjectPage() {
  const { companyId } = useParams<{ companyId: string }>();
  const router = useRouter();
  const base = `/c/${companyId}/projects`;
  return (
    <main className="page page-narrow">
      <div className="stack" style={{ gap: 4 }}>
        <Link href={base} className="small">← Projects</Link>
        <h1 className="title">New project</h1>
      </div>
      <div className="card">
        <ProjectForm companyId={companyId} onSaved={(p) => router.push(`${base}/${p.id}`)} onCancel={() => router.push(base)} />
      </div>
    </main>
  );
}
