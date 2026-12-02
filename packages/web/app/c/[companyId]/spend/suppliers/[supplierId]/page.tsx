'use client';

import { Pencil, Plus } from 'lucide-react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useState } from 'react';
import { ErrorNote } from '@/components/ErrorNote';
import { useCompany } from '@/components/Shell';
import { costAccounts, SupplierForm } from '@/components/SupplierForm';
import type { BillSummary, ChartAccount, Supplier } from '@/lib/api';
import { whtLabel } from '@/lib/labels';
import { formatDate, formatMoney } from '@/lib/money';
import { useApi } from '@/lib/useApi';

export default function SupplierPage() {
  const { companyId, supplierId } = useParams<{ companyId: string; supplierId: string }>();
  const router = useRouter();
  const { can } = useCompany();
  const { data: s, error, reload } = useApi<Supplier & { bills: BillSummary[]; owed: number }>(`/v1/companies/${companyId}/suppliers/${supplierId}`);
  const { data: chart } = useApi<ChartAccount[]>(`/v1/companies/${companyId}/accounts`);
  const [editing, setEditing] = useState(false);
  const base = `/c/${companyId}/spend`;
  if (error) return <main className="page"><ErrorNote message={error} /></main>;
  if (!s) return <main className="page muted" aria-busy>Loading…</main>;
  return (
    <main className="page page-narrow">
      <div className="stack" style={{ gap: 4 }}>
        <Link href={`${base}/suppliers`} className="small">← Suppliers</Link>
        <div className="row-between">
          <h1 className="title">{s.name}</h1>
          <div className="row" style={{ gap: 8 }}>
            {can('bills:edit') && <button className="btn" onClick={() => setEditing(!editing)}><Pencil size={15} aria-hidden /> Edit</button>}
            {can('bills:create') && <Link className="btn btn-primary" href={`${base}/bills/new`}><Plus size={16} aria-hidden /> Record a bill</Link>}
          </div>
        </div>
        <p className="muted"><span className="code">{s.code}</span> · {s.kraPin ? `KRA PIN ${s.kraPin}` : 'No KRA PIN'} · {whtLabel(s.whtCategory)}{s.email ? ` · ${s.email}` : ''}{s.phone ? ` · ${s.phone}` : ''}</p>
      </div>
      {editing && <section className="card"><SupplierForm companyId={companyId} supplier={s} accounts={costAccounts(chart)} onCancel={() => setEditing(false)} onSaved={() => { setEditing(false); reload(); }} /></section>}
      <div className="stat-strip">
        <div><span className="small muted">You owe</span><b className="figure">{formatMoney(s.owed)}</b><span className="small muted">{s.bills.filter((b) => b.status === 'unpaid').length} unpaid</span></div>
        <div><span className="small muted">Billed in total</span><b className="figure">{formatMoney(s.bills.reduce((t, b) => t + b.gross, 0))}</b><span className="small muted">{s.bills.length} bill{s.bills.length === 1 ? '' : 's'}</span></div>
        <div><span className="small muted">Usual terms</span><b className="figure">{s.paymentTermsDays} days</b><span className="small muted">{s.contactName ?? ''}</span></div>
      </div>
      <div className="table-wrap">
        <table className="table">
          <thead><tr><th>Bill</th><th>Their invoice</th><th>Dated</th><th>Due</th><th>Status</th><th className="num">Amount</th></tr></thead>
          <tbody>
            {s.bills.length === 0 && <tr><td colSpan={6} className="muted">No bills yet.</td></tr>}
            {s.bills.map((b) => (
              <tr key={b.id} className="link" onClick={() => router.push(`${base}/bills/${b.id}`)}>
                <td className="mono"><Link href={`${base}/bills/${b.id}`}>{b.number}</Link></td>
                <td className="mono small">{b.supplierReference ?? '–'}</td>
                <td>{formatDate(b.billDate)}</td>
                <td>{formatDate(b.dueDate)}</td>
                <td>{b.status === 'paid' ? <span className="chip tone-success"><span className="dot" />Paid</span> : b.overdue ? <span className="chip tone-critical"><span className="dot" />Overdue</span> : <span className="chip"><span className="dot" />To pay</span>}</td>
                <td className="num figure">{formatMoney(b.gross)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </main>
  );
}
