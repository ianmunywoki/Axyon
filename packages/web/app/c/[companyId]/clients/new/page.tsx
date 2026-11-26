'use client';

import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { ClientForm } from '@/components/ClientForm';

export default function NewClientPage() {
  const { companyId } = useParams<{ companyId: string }>();
  const router = useRouter();
  return (
    <main className="page" style={{ maxWidth: 720 }}>
      <div className="stack" style={{ gap: 4 }}>
        <Link href={`/c/${companyId}/clients`} className="small">← Clients</Link>
        <h1 className="title">New client</h1>
      </div>
      <div className="card">
        <ClientForm companyId={companyId} onSaved={(c) => router.push(`/c/${companyId}/clients/${c.id}?added=1`)} onCancel={() => router.push(`/c/${companyId}/clients`)} />
      </div>
    </main>
  );
}
