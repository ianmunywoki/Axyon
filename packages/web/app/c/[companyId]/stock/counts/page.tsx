'use client';

import { ClipboardCheck } from 'lucide-react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useRef, useState } from 'react';
import { ErrorNote } from '@/components/ErrorNote';
import { SortTh } from '@/components/SortTh';
import { StockTabs } from '@/components/StockTabs';
import { api, ApiError } from '@/lib/api';
import { formatDate, formatMoney, todayIso } from '@/lib/money';
import { type Column, useRowMotion, useSort } from '@/lib/sort';
import { COUNT_STATUS, type CountList, type StockCount, type StockLocation } from '@/lib/stock';
import { useApi } from '@/lib/useApi';

const RANK: Record<StockCount['status'], number> = { submitted: 0, draft: 1, approved: 2, rejected: 3, cancelled: 4 };
const COLUMNS: Record<'number' | 'where' | 'date' | 'by' | 'status' | 'differences' | 'value', Column<StockCount>> = {
  number: { value: (c) => c.number, first: 'desc' },
  where: { value: (c) => c.location },
  date: { value: (c) => c.date, first: 'desc' },
  by: { value: (c) => c.countedBy },
  status: { value: (c) => RANK[c.status] },
  differences: { value: (c) => c.differences, first: 'desc' },
  value: { value: (c) => c.value ?? null, first: 'desc' },
};

/** Stock counts and adjustments: counted, handed in, then approved before anything changes. */
export default function CountsPage() {
  const { companyId } = useParams<{ companyId: string }>();
  const router = useRouter();
  const { data, error, loading } = useApi<CountList>(`/v1/companies/${companyId}/stock/counts`);
  const { data: locations } = useApi<StockLocation[]>(`/v1/companies/${companyId}/stock/locations`);
  const [starting, setStarting] = useState<'count' | 'adjustment' | null>(null);
  const [locationId, setLocationId] = useState('');
  const [reason, setReason] = useState('');
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const counts = data?.counts ?? [];
  const { sorted, sort, toggle } = useSort('stock-counts', counts, COLUMNS, { key: 'status', dir: 'asc' });
  const body = useRef<HTMLTableSectionElement>(null);
  useRowMotion(body, sorted.map((c) => c.id).join());
  const open = (locations ?? []).filter((l) => l.active);
  const at = locationId || open.find((l) => l.main)?.id || '';
  const waiting = counts.filter((c) => c.status === 'submitted').length;
  const money = counts.some((c) => c.value !== undefined);
  const base = `/c/${companyId}/stock/counts`;

  async function start(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setProblem(null);
    try {
      const made = await api<StockCount>(`/v1/companies/${companyId}/stock/counts`, { method: 'POST', body: { kind: starting, locationId: at, date: todayIso(), ...(starting === 'adjustment' ? { reason: reason.trim() } : {}) } });
      router.push(`${base}/${made.id}`);
    } catch (err) {
      setProblem(err instanceof ApiError ? err.message : 'That could not be started.');
      setBusy(false);
    }
  }

  return (
    <main className="page page-narrow">
      <StockTabs companyId={companyId} />
      <div className="row-between">
        <h1 className="title">Counts</h1>
        {data?.canStart && !starting && (
          <div className="row">
            <button type="button" className="btn" onClick={() => setStarting('adjustment')}>Adjust stock</button>
            <button type="button" className="btn btn-primary" onClick={() => setStarting('count')}><ClipboardCheck size={18} aria-hidden /> Start a count</button>
          </div>
        )}
      </div>
      <p className="lead">
        {data ? (waiting > 0 ? `${waiting} count${waiting === 1 ? ' is' : 's are'} waiting for approval. ` : '') : ' '}
        Count what is on the shelf; the differences change your stock only once someone approves them.
        {data && <> Above <b className="figure">{formatMoney(data.limit).replace(/\.00$/, '')}</b> of differences, someone other than the counter approves.</>}
      </p>
      <ErrorNote message={error ?? problem} />
      {starting && (
        <form className="card stack" onSubmit={start}>
          <h2 className="heading">{starting === 'count' ? 'Start a count' : 'Adjust stock'}</h2>
          <p className="small muted">{starting === 'count' ? 'Every stocked item at the location is listed for you to count.' : 'For damage, loss or a find: say which items and how many more or fewer.'}</p>
          <div className="grid-2">
            <label className="field"><span className="label">Where</span><select className="select" value={at} onChange={(e) => setLocationId(e.target.value)}>{open.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}</select></label>
            {starting === 'adjustment' && <label className="field"><span className="label">Why</span><input className="input" value={reason} maxLength={300} onChange={(e) => setReason(e.target.value)} placeholder="Water damage in the store" required minLength={3} /></label>}
          </div>
          <div className="row" style={{ justifyContent: 'flex-end' }}>
            <button type="button" className="btn" onClick={() => setStarting(null)}>Cancel</button>
            <button className="btn btn-primary" disabled={busy || !at}>{busy ? 'Starting…' : 'Start'}</button>
          </div>
        </form>
      )}
      {counts.length === 0 && !loading && !error ? (
        <div className="card empty"><ClipboardCheck size={24} aria-hidden className="muted" /><p className="heading">No counts yet</p><p className="muted">A count checks what Axyon holds against what is really there.</p></div>
      ) : (
        <div className="table-wrap">
          <table className="table" aria-busy={loading}>
            <thead>
              <tr>
                <SortTh k="number" sort={sort} onSort={toggle}>Count</SortTh>
                <SortTh k="where" sort={sort} onSort={toggle}>Where</SortTh>
                <SortTh k="date" sort={sort} onSort={toggle}>Date</SortTh>
                <SortTh k="by" sort={sort} onSort={toggle}>By</SortTh>
                <SortTh k="status" sort={sort} onSort={toggle}>Status</SortTh>
                <SortTh k="differences" sort={sort} onSort={toggle} num>Differences</SortTh>
                {money && <SortTh k="value" sort={sort} onSort={toggle} num>At cost</SortTh>}
              </tr>
            </thead>
            <tbody ref={body}>
              {sorted.map((c) => (
                <tr key={c.id} data-key={c.id} className="link" onClick={() => router.push(`${base}/${c.id}`)}>
                  <td><Link href={`${base}/${c.id}`}>{c.number}</Link><span className="small muted" style={{ display: 'block' }}>{c.kind === 'count' ? 'Count' : c.reason ?? 'Adjustment'}</span></td>
                  <td>{c.location}</td>
                  <td>{formatDate(c.date)}</td>
                  <td>{c.countedBy}</td>
                  <td><span className={`chip ${COUNT_STATUS[c.status].tone}`}><span className="dot" />{COUNT_STATUS[c.status].label}</span></td>
                  <td className="num figure">{c.status === 'draft' ? '–' : c.differences}</td>
                  {money && <td className="num figure">{c.status === 'draft' || c.value === undefined ? '–' : formatMoney(c.value)}</td>}
                </tr>
              ))}
            </tbody>
            <tfoot><tr><td colSpan={money ? 7 : 6}>{sorted.length} count{sorted.length === 1 ? '' : 's'}</td></tr></tfoot>
          </table>
        </div>
      )}
    </main>
  );
}
