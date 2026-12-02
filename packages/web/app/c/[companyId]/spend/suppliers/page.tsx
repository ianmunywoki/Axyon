'use client';

import { Plus, Store } from 'lucide-react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { ErrorNote } from '@/components/ErrorNote';
import { useCompany } from '@/components/Shell';
import { SpendTabs } from '@/components/SpendTabs';
import type { SupplierSummary } from '@/lib/api';
import { whtLabel } from '@/lib/labels';
import { formatMoney } from '@/lib/money';
import { useApi } from '@/lib/useApi';

export default function SuppliersPage() {
  const { companyId } = useParams<{ companyId: string }>();
  const router = useRouter();
  const { can } = useCompany();
  const { data, error, loading } = useApi<SupplierSummary[]>(`/v1/companies/${companyId}/suppliers`);
  const base = `/c/${companyId}/spend/suppliers`;
  return (
    <main className="page page-narrow">
      <SpendTabs companyId={companyId} />
      <div className="row-between">
        <h1 className="title">Suppliers</h1>
        {can('bills:create') && <Link className="btn btn-primary" href={`${base}/new`}><Plus size={18} aria-hidden /> New supplier</Link>}
      </div>
      <ErrorNote message={error} />
      {data && data.length === 0 && !loading ? (
        <div className="card empty"><Store size={24} aria-hidden className="muted" /><p className="heading">No suppliers yet</p><p className="muted">Add the people and firms you pay: landlord, internet, freelancers, software.</p></div>
      ) : (
        <div className="table-wrap">
          <table className="table" aria-busy={loading}>
            <thead><tr><th>Supplier</th><th>KRA PIN</th><th>Withholding</th><th className="num">Billed this year</th><th className="num">You owe</th></tr></thead>
            <tbody>
              {(data ?? []).map((s) => (
                <tr key={s.id} className="link" onClick={() => router.push(`${base}/${s.id}`)}>
                  <td><Link href={`${base}/${s.id}`}>{s.name}</Link><span className="code" style={{ display: 'block' }}>{s.code}</span></td>
                  <td className="mono small">{s.kraPin ?? <span style={{ color: 'var(--warning-ink)' }}>Missing</span>}</td>
                  <td className="small">{whtLabel(s.whtCategory)}</td>
                  <td className="num figure">{formatMoney(s.billedThisYear)}</td>
                  <td className="num figure" style={{ fontWeight: s.owed ? 600 : undefined }}>{formatMoney(s.owed)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </main>
  );
}
