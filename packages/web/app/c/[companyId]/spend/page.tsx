'use client';

import { AlertTriangle, Plus, ReceiptText, Search } from 'lucide-react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useMemo, useState } from 'react';
import { ErrorNote } from '@/components/ErrorNote';
import { useCompany } from '@/components/Shell';
import { SpendTabs } from '@/components/SpendTabs';
import type { BillSummary, SpendSummary } from '@/lib/api';
import { formatDate, formatMoney } from '@/lib/money';
import { useApi } from '@/lib/useApi';

const FILTERS = [
  { value: 'unpaid', label: 'To pay' },
  { value: 'overdue', label: 'Overdue' },
  { value: 'paid', label: 'Paid' },
  { value: '', label: 'All' },
];

export default function BillsPage() {
  const { companyId } = useParams<{ companyId: string }>();
  const router = useRouter();
  const { can } = useCompany();
  const [status, setStatus] = useState('unpaid');
  const [q, setQ] = useState('');
  const { data: all, error, loading } = useApi<BillSummary[]>(`/v1/companies/${companyId}/bills`);
  const { data: sum } = useApi<SpendSummary>(`/v1/companies/${companyId}/bills/summary`);
  const base = `/c/${companyId}/spend`;

  const data = useMemo(() => {
    let list = all ?? [];
    if (status === 'overdue') list = list.filter((b) => b.overdue);
    else if (status) list = list.filter((b) => b.status === status);
    const n = q.trim().toLowerCase();
    if (n) list = list.filter((b) => [b.number, b.supplier, b.supplierCode, b.supplierReference ?? ''].some((s) => s.toLowerCase().includes(n)));
    return list;
  }, [all, status, q]);
  const overdueCount = (all ?? []).filter((b) => b.overdue).length;

  return (
    <main className="page page-narrow">
      <SpendTabs companyId={companyId} />
      <div className="row-between">
        <h1 className="title">Bills</h1>
        {can('bills:create') && <Link className="btn btn-primary" href={`${base}/bills/new`}><Plus size={18} aria-hidden /> Record a bill</Link>}
      </div>

      {sum && (
        <div className="stat-strip stat-strip-4">
          <div><span className="small muted">You owe suppliers</span><b className="figure">{formatMoney(sum.owed)}</b><span className="small muted">{sum.unpaid} bill{sum.unpaid === 1 ? '' : 's'} to pay</span></div>
          <div><span className="small muted">Overdue</span><b className="figure" style={{ color: sum.overdue ? 'var(--critical)' : undefined }}>{formatMoney(sum.overdue)}</b><span className="small muted">past the supplier’s due date</span></div>
          <div><span className="small muted">Due in the next 7 days</span><b className="figure">{formatMoney(sum.dueThisWeek)}</b><span className="small muted">after withholding tax</span></div>
          <div><span className="small muted">Withholding tax to KRA</span><b className="figure" style={{ color: sum.whtDue ? 'var(--warning-ink)' : undefined }}>{formatMoney(sum.whtDue)}</b><span className="small muted">due {formatDate(sum.whtDueDate)}{sum.whtThisMonth ? ` · ${formatMoney(sum.whtThisMonth)} building this month` : ''}</span></div>
        </div>
      )}

      <div className="row-between">
        <div className="segmented" role="group" aria-label="Filter bills">
          {FILTERS.map((f) => (
            <button key={f.value} aria-pressed={status === f.value} onClick={() => setStatus(f.value)}>
              {f.label}{f.value === 'overdue' && overdueCount > 0 && <span className="count">{overdueCount}</span>}
            </button>
          ))}
        </div>
        <div className="combo-input search">
          <Search size={16} aria-hidden className="muted" />
          <input className="input" aria-label="Search bills" placeholder="Supplier, their invoice or bill number" value={q} onChange={(e) => setQ(e.target.value)} />
        </div>
      </div>
      <ErrorNote message={error} />

      {data.length === 0 && !loading ? (
        <div className="card empty">
          <ReceiptText size={24} aria-hidden className="muted" />
          <p className="heading">{status === 'unpaid' && !q ? 'Nothing to pay' : 'Nothing matches'}</p>
          {status === 'unpaid' && !q && <p className="muted">Record supplier invoices as they arrive, so you can see what you owe and claim the VAT.</p>}
        </div>
      ) : (
        <div className="table-wrap">
          <table className="table" aria-busy={loading}>
            <thead><tr><th>Supplier</th><th>Their invoice</th><th>Bill date</th><th>Due</th><th>Status</th><th className="num">Amount</th></tr></thead>
            <tbody>
              {data.map((b) => (
                <tr key={b.id} className="link" onClick={() => router.push(`${base}/bills/${b.id}`)}>
                  <td><Link href={`${base}/bills/${b.id}`}>{b.supplier}</Link><span className="code" style={{ display: 'block' }}>{b.number}</span></td>
                  <td className="mono small">{b.supplierReference ?? '–'}{b.flagged && <span title="Needs attention for tax" style={{ color: 'var(--warning-ink)', marginLeft: 6 }}><AlertTriangle size={13} aria-label="Tax flag" /></span>}</td>
                  <td>{formatDate(b.billDate)}</td>
                  <td style={b.overdue ? { color: 'var(--critical)' } : undefined}>{formatDate(b.dueDate)}</td>
                  <td>{b.status === 'paid' ? <span className="chip tone-success"><span className="dot" />Paid</span> : b.overdue ? <span className="chip tone-critical"><span className="dot" />Overdue</span> : <span className="chip"><span className="dot" />To pay</span>}</td>
                  <td className="num figure">{formatMoney(b.gross)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </main>
  );
}
