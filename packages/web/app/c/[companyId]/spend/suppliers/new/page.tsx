'use client';

import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { costAccounts, SupplierForm } from '@/components/SupplierForm';
import type { ChartAccount } from '@/lib/api';
import { useApi } from '@/lib/useApi';

export default function NewSupplierPage() {
  const { companyId } = useParams<{ companyId: string }>();
  const router = useRouter();
  const { data: chart } = useApi<ChartAccount[]>(`/v1/companies/${companyId}/accounts`);
  return (
    <main className="page page-narrow" style={{ maxWidth: 760 }}>
      <div className="stack" style={{ gap: 4 }}>
        <Link href={`/c/${companyId}/spend/suppliers`} className="small">← Suppliers</Link>
        <h1 className="title">New supplier</h1>
      </div>
      <section className="card"><SupplierForm companyId={companyId} accounts={costAccounts(chart)} onCancel={() => router.back()} onSaved={(s) => router.push(`/c/${companyId}/spend/suppliers/${s.id}`)} /></section>
    </main>
  );
}
