'use client';

import { FileText, Plus } from 'lucide-react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useState } from 'react';
import { ErrorNote } from '@/components/ErrorNote';
import { StatusChip } from '@/components/StatusChip';
import type { InvoiceSummary } from '@/lib/api';
import { formatDate, formatMoney, todayIso } from '@/lib/money';
import { useApi } from '@/lib/useApi';

const FILTERS = [
  { value: '', label: 'All' },
  { value: 'issued', label: 'Unpaid' },
  { value: 'part_paid', label: 'Part paid' },
  { value: 'paid', label: 'Paid' },
];

export default function InvoicesPage() {
  const { companyId } = useParams<{ companyId: string }>();
  const router = useRouter();
  const [status, setStatus] = useState('');
  // One request; the filters and the summary figures all come from the same list, so they always agree.
  const { data: all, error, loading } = useApi<InvoiceSummary[]>(`/v1/companies/${companyId}/invoices?limit=200`);
  const data = all && (status ? all.filter((i) => i.status === status) : all);

  const today = todayIso();
  const open = (all ?? []).filter((i) => i.status === 'issued' || i.status === 'part_paid');
  const overdue = open.filter((i) => i.dueDate < today);
  const figure = (value: string | number) => (all ? value : '–');
  const base = `/c/${companyId}/invoices`;

  return (
    <main className="page">
      <div className="row-between">
        <h1 className="title">Invoices</h1>
        <Link className="btn btn-primary" href={`${base}/new`}>
          <Plus size={20} aria-hidden /> New invoice
        </Link>
      </div>

      <div className="grid-3">
        <div className="card stat">
          <div className="muted">Open invoices</div>
          <div className="value">{figure(open.length)}</div>
        </div>
        <div className="card stat">
          <div className="muted">Overdue</div>
          <div className="value">{figure(overdue.length)}</div>
        </div>
        <div className="card stat">
          <div className="muted">Issued, all time</div>
          <div className="value">{figure(formatMoney((all ?? []).reduce((t, i) => t + i.gross, 0)))}</div>
        </div>
      </div>

      <div className="row" role="group" aria-label="Filter by status">
        {FILTERS.map((f) => (
          <button key={f.value} className="btn" aria-pressed={status === f.value} style={status === f.value ? { background: 'var(--axis-soft)', borderColor: 'var(--axis)' } : undefined} onClick={() => setStatus(f.value)}>
            {f.label}
          </button>
        ))}
      </div>

      <ErrorNote message={error} />

      {data && data.length === 0 ? (
        <div className="card empty">
          <FileText size={24} aria-hidden className="muted" />
          <p className="heading">{status ? 'No invoices with this status' : 'No invoices yet'}</p>
          {!status && <p className="muted">Issue your first invoice. Axyon posts it to your books and works out the VAT.</p>}
          {!status && <Link className="btn btn-primary" href={`${base}/new`}>New invoice</Link>}
        </div>
      ) : (
        <div className="table-wrap">
          <table className="table" aria-busy={loading}>
            <thead>
              <tr>
                <th>Number</th>
                <th>Client</th>
                <th>Issued</th>
                <th>Due</th>
                <th>Status</th>
                <th className="num">Amount</th>
              </tr>
            </thead>
            <tbody>
              {(data ?? []).map((inv) => {
                const late = (inv.status === 'issued' || inv.status === 'part_paid') && inv.dueDate < today;
                return (
                  <tr key={inv.id} className="link" onClick={() => router.push(`${base}/${inv.id}`)}>
                    <td className="mono"><Link href={`${base}/${inv.id}`}>{inv.number}</Link></td>
                    <td>{inv.client}</td>
                    <td>{formatDate(inv.issueDate)}</td>
                    <td>
                      {formatDate(inv.dueDate)}
                      {late && <span className="chip tone-critical" style={{ marginLeft: 8 }}><span className="dot" aria-hidden />Overdue</span>}
                    </td>
                    <td><StatusChip status={inv.status} /></td>
                    <td className="num figure">{formatMoney(inv.gross)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </main>
  );
}
