'use client';

import { FileSignature, Plus, Search } from 'lucide-react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useMemo, useState } from 'react';
import { ErrorNote } from '@/components/ErrorNote';
import { SalesTabs } from '@/components/SalesTabs';
import { useCompany } from '@/components/Shell';
import { StatusChip } from '@/components/StatusChip';
import type { QuoteSummary } from '@/lib/api';
import { formatDate, formatMoney, todayIso } from '@/lib/money';
import { useApi } from '@/lib/useApi';

const FILTERS = [
  { value: '', label: 'All' },
  { value: 'open', label: 'Open' },
  { value: 'accepted', label: 'Accepted' },
  { value: 'converted', label: 'Invoiced' },
  { value: 'closed', label: 'Declined or expired' },
];

const daysBetween = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);

export default function QuotesPage() {
  const { companyId } = useParams<{ companyId: string }>();
  const router = useRouter();
  const { can } = useCompany();
  const [status, setStatus] = useState('');
  const [q, setQ] = useState('');
  const { data: all, error, loading } = useApi<QuoteSummary[]>(`/v1/companies/${companyId}/quotes`);
  const base = `/c/${companyId}/quotes`;
  const today = todayIso();

  const open = (all ?? []).filter((x) => x.status === 'open');
  const accepted = (all ?? []).filter((x) => x.status === 'accepted');
  const won = (all ?? []).filter((x) => x.status === 'accepted' || x.status === 'converted');
  const decided = (all ?? []).filter((x) => x.status !== 'open' && x.status !== 'expired').length + (all ?? []).filter((x) => x.status === 'expired').length;
  const rate = decided ? Math.round((won.length / decided) * 100) : null;

  const data = useMemo(() => {
    let list = all ?? [];
    if (status === 'closed') list = list.filter((x) => x.status === 'declined' || x.status === 'expired');
    else if (status) list = list.filter((x) => x.status === status);
    const needle = q.trim().toLowerCase();
    if (needle) list = list.filter((x) => [x.number, x.client, x.clientCode ?? ''].some((s) => s.toLowerCase().includes(needle)));
    return list;
  }, [all, status, q]);

  return (
    <main className="page page-narrow">
      <SalesTabs companyId={companyId} />
      <div className="row-between">
        <h1 className="title">Quotes</h1>
        {can('invoices:create') && (
          <Link className="btn btn-primary" href={`${base}/new`}><Plus size={18} aria-hidden /> New quote</Link>
        )}
      </div>

      {all && all.length > 0 && (
        <div className="stat-strip">
          <div><span className="small muted">Open</span><b className="figure">{formatMoney(open.reduce((t, x) => t + x.gross, 0))}</b><span className="small muted">{open.length} quote{open.length === 1 ? '' : 's'}</span></div>
          <div><span className="small muted">Accepted, not yet invoiced</span><b className="figure" style={{ color: accepted.length ? 'var(--success)' : undefined }}>{formatMoney(accepted.reduce((t, x) => t + x.gross, 0))}</b><span className="small muted">{accepted.length ? 'Turn them into invoices' : 'Nothing waiting'}</span></div>
          <div><span className="small muted">Win rate</span><b className="figure">{rate === null ? '–' : `${rate}%`}</b><span className="small muted">of quotes with an answer</span></div>
        </div>
      )}

      <div className="row-between">
        <div className="segmented" role="group" aria-label="Filter quotes">
          {FILTERS.map((f) => (
            <button key={f.value} aria-pressed={status === f.value} onClick={() => setStatus(f.value)}>
              {f.label}
              {f.value === 'accepted' && accepted.length > 0 && <span className="count count-good">{accepted.length}</span>}
            </button>
          ))}
        </div>
        <div className="combo-input search">
          <Search size={16} aria-hidden className="muted" />
          <input className="input" aria-label="Search quotes" placeholder="Number, client or client ID" value={q} onChange={(e) => setQ(e.target.value)} />
        </div>
      </div>

      <ErrorNote message={error} />

      {data.length === 0 && !loading ? (
        <div className="card empty">
          <FileSignature size={24} aria-hidden className="muted" />
          <p className="heading">{status || q ? 'Nothing matches' : 'No quotes yet'}</p>
          {!status && !q && <p className="muted">Send a quote first; when the client accepts, it becomes an invoice in one step.</p>}
          {!status && !q && can('invoices:create') && <Link className="btn btn-primary" href={`${base}/new`}>New quote</Link>}
        </div>
      ) : (
        <div className="table-wrap">
          <table className="table" aria-busy={loading}>
            <thead>
              <tr><th>Number</th><th>Client</th><th>Date</th><th>Valid until</th><th>Status</th><th className="num">Amount</th></tr>
            </thead>
            <tbody>
              {data.map((x) => {
                const left = daysBetween(today, x.expiryDate);
                return (
                  <tr key={x.id} className="link" onClick={() => router.push(`${base}/${x.id}`)}>
                    <td className="mono"><Link href={`${base}/${x.id}`}>{x.number}</Link></td>
                    <td>{x.client}{x.clientCode && <span className="code" style={{ display: 'block' }}>{x.clientCode}</span>}</td>
                    <td>{formatDate(x.issueDate)}</td>
                    <td>
                      {formatDate(x.expiryDate)}
                      {x.status === 'open' && left <= 7 && <span className="small" style={{ display: 'block', color: 'var(--warning-ink)' }}>{left === 0 ? 'Last day' : `${left} day${left === 1 ? '' : 's'} left`}</span>}
                    </td>
                    <td><StatusChip status={x.status} quote /></td>
                    <td className="num figure">{formatMoney(x.gross)}</td>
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
