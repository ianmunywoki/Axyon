'use client';

import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { EmployeeForm } from '@/components/EmployeeForm';
import type { PeopleOptions } from '@/lib/people';
import { useApi } from '@/lib/useApi';

export default function NewEmployeePage() {
  const { companyId } = useParams<{ companyId: string }>();
  const router = useRouter();
  const { data: options } = useApi<PeopleOptions>(`/v1/companies/${companyId}/people/options`);
  return (
    <main className="page page-narrow" style={{ maxWidth: 860 }}>
      <div className="stack" style={{ gap: 4 }}>
        <Link href={`/c/${companyId}/people`} className="small">← People</Link>
        <h1 className="title">New employee</h1>
        <p className="muted">Only the name and start date are needed now. You set their pay on the next page.</p>
      </div>
      <section className="card"><EmployeeForm companyId={companyId} divisions={options?.divisions ?? []} onCancel={() => router.back()} onSaved={(d) => router.push(`/c/${companyId}/people/${d.employee.id}`)} /></section>
    </main>
  );
}
