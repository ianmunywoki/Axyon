'use client';

import { ClipboardList, Plus, Search } from 'lucide-react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useMemo, useRef, useState } from 'react';
import { ErrorNote } from '@/components/ErrorNote';
import { SortTh } from '@/components/SortTh';
import { SpendTabs } from '@/components/SpendTabs';
import { formatDate, formatMoney } from '@/lib/money';
import { type Column, useRowMotion, useSort } from '@/lib/sort';
import { ORDER_RANK, ORDER_STATUS, type OrderList, type OrderSummary } from '@/lib/stock';
import { useApi } from '@/lib/useApi';

const COLUMNS: Record<'number' | 'supplier' | 'ordered' | 'expected' | 'status' | 'amount', Column<OrderSummary>> = {
  number: { value: (o) => o.number, first: 'desc' },
  supplier: { value: (o) => o.supplier },
  ordered: { value: (o) => o.orderDate, first: 'desc' },
  expected: { value: (o) => o.expectedOn },
  status: { value: (o) => ORDER_RANK[o.status] },
  amount: { value: (o) => o.gross, first: 'desc' },
};
const FILTERS = [{ value: 'open', label: 'Open' }, { value: 'draft', label: 'To approve' }, { value: 'done', label: 'Closed' }, { value: '', label: 'All' }];
const isOpen = (o: OrderSummary) => ['draft', 'approved', 'sent', 'part_received', 'received'].includes(o.status);
const fig = (c: number) => formatMoney(c).replace(/\.00$/, '');

/** Purchase orders: raised, approved by someone else, sent, received, then billed. */
export default function OrdersPage() {
  const { companyId } = useParams<{ companyId: string }>();
  const router = useRouter();
  const { data, error, loading } = useApi<OrderList>(`/v1/companies/${companyId}/purchase-orders`);
  const [status, setStatus] = useState('open');
  const [q, setQ] = useState('');
  const all = useMemo(() => data?.orders ?? [], [data]);
  const shown = useMemo(() => {
    let list = all;
    if (status === 'open') list = list.filter(isOpen);
    else if (status === 'draft') list = list.filter((o) => o.status === 'draft');
    else if (status === 'done') list = list.filter((o) => !isOpen(o));
    const n = q.trim().toLowerCase();
    if (n) list = list.filter((o) => [o.number, o.supplier, o.supplierCode].some((s) => s.toLowerCase().includes(n)));
    return list;
  }, [all, status, q]);
  const { sorted, sort, toggle } = useSort('purchase-orders', shown, COLUMNS, { key: 'status', dir: 'asc' });
  const body = useRef<HTMLTableSectionElement>(null);
  useRowMotion(body, sorted.map((o) => o.id).join());
  const base = `/c/${companyId}/spend/orders`;
  const drafts = all.filter((o) => o.status === 'draft').length;
  const coming = all.filter((o) => ['approved', 'sent', 'part_received'].includes(o.status));
  const shownGross = sorted.reduce((t, o) => t + o.gross, 0);

  return (
    <main className="page page-narrow">
      <SpendTabs companyId={companyId} />
      <div className="row-between">
        <h1 className="title">Purchase orders</h1>
        {data?.canRaise && <Link className="btn btn-primary" href={`${base}/new`}><Plus size={18} aria-hidden /> New order</Link>}
      </div>
      <p className="lead">
        {data ? (all.length === 0 ? 'No orders yet. Raise one to say what you are buying, from whom, at what price.' : (
          <>
            {coming.length > 0 ? <>Goods worth <b className="figure" style={{ color: 'var(--ink)' }}>{fig(coming.reduce((t, o) => t + o.gross, 0))}</b> are on order on {coming.length} order{coming.length === 1 ? '' : 's'}</> : 'Nothing is on order'}
            {drafts > 0 ? <>; <b className="figure" style={{ color: 'var(--warning-ink)' }}>{drafts}</b> wait{drafts === 1 ? 's' : ''} for approval.</> : '.'}
          </>
        )) : ' '}
      </p>
      <ErrorNote message={error} />
      <div className="row-between viz-tools-row">
        <div className="segmented" role="group" aria-label="Filter orders">
          {FILTERS.map((f) => <button key={f.value} aria-pressed={status === f.value} onClick={() => setStatus(f.value)}>{f.label}{f.value === 'draft' && drafts > 0 && <span className="count">{drafts}</span>}</button>)}
        </div>
        <div className="combo-input search">
          <Search size={16} aria-hidden className="muted" />
          <input className="input" aria-label="Search orders" placeholder="Supplier or order number" value={q} onChange={(e) => setQ(e.target.value)} />
        </div>
      </div>
      {sorted.length === 0 && !loading && !error ? (
        <div className="card empty">
          <ClipboardList size={24} aria-hidden className="muted" />
          <p className="heading">{all.length === 0 ? 'No orders yet' : 'Nothing matches'}</p>
          {all.length === 0 && data?.canRaise && <Link className="btn btn-primary" href={`${base}/new`}>New order</Link>}
          {all.length > 0 && <button type="button" className="btn" onClick={() => { setQ(''); setStatus(''); }}>Show every order</button>}
        </div>
      ) : (
        <div className="table-wrap">
          <table className="table" aria-busy={loading}>
            <thead>
              <tr>
                <SortTh k="supplier" sort={sort} onSort={toggle}>Supplier</SortTh>
                <SortTh k="ordered" sort={sort} onSort={toggle}>Ordered</SortTh>
                <SortTh k="expected" sort={sort} onSort={toggle}>Expected</SortTh>
                <SortTh k="status" sort={sort} onSort={toggle}>Status</SortTh>
                <SortTh k="amount" sort={sort} onSort={toggle} num>Amount</SortTh>
              </tr>
            </thead>
            <tbody ref={body}>
              {sorted.map((o) => (
                <tr key={o.id} data-key={o.id} className="link" onClick={() => router.push(`${base}/${o.id}`)}>
                  <td><Link href={`${base}/${o.id}`}>{o.supplier}</Link><span className="code" style={{ display: 'block' }}>{o.number}</span></td>
                  <td>{formatDate(o.orderDate)}<span className="small muted" style={{ display: 'block' }}>by {o.raisedBy}</span></td>
                  <td>{o.expectedOn ? formatDate(o.expectedOn) : '–'}</td>
                  <td><span className={`chip ${ORDER_STATUS[o.status].tone}`}><span className="dot" />{ORDER_STATUS[o.status].label}</span></td>
                  <td className="num figure">{formatMoney(o.gross)}</td>
                </tr>
              ))}
            </tbody>
            <tfoot><tr><td colSpan={4}>{sorted.length} order{sorted.length === 1 ? '' : 's'}</td><td className="num figure">{formatMoney(shownGross)}</td></tr></tfoot>
          </table>
        </div>
      )}
    </main>
  );
}
