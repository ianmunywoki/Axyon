'use client';

import { AlertTriangle, Plus, ReceiptText, Search } from 'lucide-react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ErrorNote } from '@/components/ErrorNote';
import { useCompany } from '@/components/Shell';
import { SortTh } from '@/components/SortTh';
import { SpendTabs } from '@/components/SpendTabs';
import { BILL_PICKS, billInFocus, billMatchesPick, billPickLabel, PayCalendar, toPay } from '@/components/viz/PayCalendar';
import { PickChip } from '@/components/viz/VizFrame';
import type { BillSummary, SpendSummary } from '@/lib/api';
import { billStatusRank } from '@/lib/labels';
import { type Pick, pickMatches, useCheckedPick, useLinked, useReducedMotion } from '@/lib/linked';
import { formatDate, formatMoney, todayIso } from '@/lib/money';
import { type Column, useRowMotion, useSort } from '@/lib/sort';
import { useApi } from '@/lib/useApi';

const COLUMNS: Record<'supplier' | 'reference' | 'dated' | 'due' | 'status' | 'amount', Column<BillSummary>> = {
  supplier: { value: (b) => b.supplier },
  reference: { value: (b) => b.supplierReference },
  dated: { value: (b) => b.billDate, first: 'desc' },
  due: { value: (b) => b.dueDate, first: 'desc' },
  status: { value: billStatusRank },
  amount: { value: (b) => b.gross, first: 'desc' },
};

const FILTERS = [
  { value: 'unpaid', label: 'To pay' },
  { value: 'overdue', label: 'Overdue' },
  { value: 'paid', label: 'Paid' },
  { value: '', label: 'All' },
];

const fig = (c: number) => formatMoney(c).replace(/\.00$/, '');

export default function BillsPage() {
  const { companyId } = useParams<{ companyId: string }>();
  const router = useRouter();
  const { can } = useCompany();
  const [status, setStatus] = useState('unpaid');
  const [q, setQ] = useState('');
  const { data: all, error, loading } = useApi<BillSummary[]>(`/v1/companies/${companyId}/bills`);
  const { data: sum } = useApi<SpendSummary>(`/v1/companies/${companyId}/bills/summary`);
  const linked = useLinked();
  const { hover, setHover, setPick } = linked;
  // Only picks the Pay Calendar makes; anything else in the address is ignored, then dropped.
  const pick = linked.pick && (BILL_PICKS as readonly string[]).includes(linked.pick.kind) ? linked.pick : null;
  const reduce = useReducedMotion();
  const today = todayIso();
  useCheckedPick(linked, !!all, (p) => {
    if (!pickMatches(p, BILL_PICKS, all ?? [], billMatchesPick)) return false;
    // A bill picked by a link and since paid: show it, rather than hide it behind "To pay".
    if (p.kind === 'bill' && all?.find((b) => b.id === p.id)?.status === 'paid') setStatus('');
    return true;
  });
  const tools = useRef<HTMLDivElement>(null);
  const base = `/c/${companyId}/spend`;

  const data = useMemo(() => {
    let list = all ?? [];
    if (pick) list = list.filter((b) => billMatchesPick(pick, b));
    if (status === 'overdue') list = list.filter((b) => b.overdue);
    else if (status) list = list.filter((b) => b.status === status);
    const n = q.trim().toLowerCase();
    if (n) list = list.filter((b) => [b.number, b.supplier, b.supplierCode, b.supplierReference ?? ''].some((s) => s.toLowerCase().includes(n)));
    return list;
  }, [all, status, q, pick]);
  const { sorted, sort, toggle } = useSort('bills', data, COLUMNS, { key: 'due', dir: 'asc' });
  const body = useRef<HTMLTableSectionElement>(null);
  useRowMotion(body, sorted.map((b) => b.id).join());
  const overdueCount = (all ?? []).filter((b) => b.overdue).length;

  // A pick from the calendar is always unpaid bills: don't let the Paid or Overdue filter hide it.
  const pickFromCalendar = (p: Pick | null) => {
    if (p && status !== 'unpaid' && status !== '') setStatus('unpaid');
    setPick(p);
  };
  const show = () => tools.current?.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'start' });
  // A new pick brings its first row on screen if it isn't already (never on hover).
  useEffect(() => {
    if (!pick) return;
    body.current?.querySelector('tr')?.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'nearest' });
  }, [pick, reduce]);

  const shownGross = sorted.reduce((t, b) => t + b.gross, 0);
  const shownUnpaid = sorted.filter((b) => b.status === 'unpaid');
  const shownToPay = shownUnpaid.reduce((t, b) => t + toPay(b), 0);

  return (
    <main className="page page-narrow">
      <SpendTabs companyId={companyId} />
      <div className="row-between">
        <h1 className="title">Bills</h1>
        {can('bills:create') && <Link className="btn btn-primary" href={`${base}/bills/new`}><Plus size={18} aria-hidden /> Record a bill</Link>}
      </div>

      <p className="lead">
        {sum ? (
          sum.unpaid === 0 ? ((all?.length ?? 0) > 0 ? 'Nothing to pay: every bill you recorded is paid.' : 'Nothing to pay yet.') : (
            <>
              You owe suppliers <b className="figure" style={{ color: 'var(--ink)' }}>{fig(sum.owed)}</b> on {sum.unpaid} bill{sum.unpaid === 1 ? '' : 's'}
              {sum.overdue > 0 && <>; <b className="figure" style={{ color: 'var(--critical)' }}>{fig(sum.overdue)}</b> is overdue</>}
              {sum.dueThisWeek > 0 ? <>{sum.overdue > 0 ? ' and' : ';'} <b className="figure" style={{ color: 'var(--ink)' }}>{fig(sum.dueThisWeek)}</b> falls due in the next 7 days.</> : '.'}
              {sum.owedGross > sum.owed && <> That is what they will be paid: <span className="figure">{fig(sum.owedGross)}</span> billed, less <span className="figure">{fig(sum.owedGross - sum.owed)}</span> withholding tax you pay to KRA.</>}
            </>
          )
        ) : ' '}
      </p>

      {sum && sum.whtPast.length > 0 && (
        <div className="alert alert-warning" role="note">
          <AlertTriangle size={16} aria-hidden />
          <span>{whtPastText(sum.whtPast)}</span>
        </div>
      )}

      {!error && (
        <PayCalendar
          bills={all}
          summary={sum}
          today={today}
          linked={linked}
          onPick={pickFromCalendar}
          onShow={show}
          billHref={(id) => `${base}/bills/${id}`}
          newBillHref={can('bills:create') ? `${base}/bills/new` : null}
          canPay={can('bills:approve')}
        />
      )}

      <div className="row-between viz-tools-row" ref={tools}>
        <div className="viz-tools">
          <div className="segmented" role="group" aria-label="Filter bills">
            {FILTERS.map((f) => (
              <button key={f.value} aria-pressed={status === f.value} onClick={() => setStatus(f.value)}>
                {f.label}{f.value === 'overdue' && overdueCount > 0 && <span className="count">{overdueCount}</span>}
              </button>
            ))}
          </div>
          <PickChip pick={pick} label={billPickLabel(pick, all, today)} onClear={() => setPick(null)} />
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
          <p className="heading">{status === 'unpaid' && !q && !pick ? 'Nothing to pay' : 'Nothing matches'}</p>
          {status === 'unpaid' && !q && !pick && <p className="muted">Record supplier invoices as they arrive, so you can see what you owe and claim the VAT.</p>}
          {status === 'unpaid' && !q && !pick && can('bills:create') && <Link className="btn btn-primary" href={`${base}/bills/new`}>Record a bill</Link>}
          {(q || pick || status !== 'unpaid') && <button type="button" className="btn" onClick={() => { setQ(''); setPick(null); setStatus('unpaid'); }}>Show bills to pay</button>}
        </div>
      ) : (
        <div className="table-wrap">
          <table className="table" aria-busy={loading}>
            <thead>
              <tr>
                <SortTh k="supplier" sort={sort} onSort={toggle}>Supplier</SortTh>
                <SortTh k="reference" sort={sort} onSort={toggle}>Their invoice</SortTh>
                <SortTh k="dated" sort={sort} onSort={toggle}>Bill date</SortTh>
                <SortTh k="due" sort={sort} onSort={toggle}>Due</SortTh>
                <SortTh k="status" sort={sort} onSort={toggle}>Status</SortTh>
                <SortTh k="amount" sort={sort} onSort={toggle} num>Amount</SortTh>
              </tr>
            </thead>
            <tbody ref={body}>
              {sorted.map((b) => (
                <tr key={b.id} data-key={b.id} className="link" data-hot={billInFocus(hover, b) || undefined}
                  onPointerEnter={(e) => { if (e.pointerType !== 'touch') setHover(b.id); }} onPointerLeave={() => setHover(null)}
                  onClick={() => router.push(`${base}/bills/${b.id}`)}>
                  <td><Link href={`${base}/bills/${b.id}`}>{b.supplier}</Link><span className="code" style={{ display: 'block' }}>{b.number}</span></td>
                  <td className="mono small">{b.supplierReference ?? '–'}{b.flagged && <span title="Needs attention for tax" style={{ color: 'var(--warning-ink)', marginLeft: 6 }}><AlertTriangle size={13} aria-label="Tax flag" /></span>}</td>
                  <td>{formatDate(b.billDate)}</td>
                  <td style={b.overdue ? { color: 'var(--critical)' } : undefined}>{formatDate(b.dueDate)}</td>
                  <td>{b.status === 'paid' ? <span className="chip tone-success"><span className="dot" />Paid</span> : b.overdue ? <span className="chip tone-critical"><span className="dot" />Overdue</span> : <span className="chip"><span className="dot" />To pay</span>}</td>
                  <td className="num figure">{formatMoney(b.gross)}</td>
                </tr>
              ))}
            </tbody>
            {sorted.length > 0 && (
              <tfoot>
                <tr>
                  <td colSpan={5}>{sorted.length} bill{sorted.length === 1 ? '' : 's'}</td>
                  <td className="num figure">
                    {formatMoney(shownGross)}
                    {shownUnpaid.length > 0 && shownToPay !== shownGross && (
                      <span className="small muted" style={{ display: 'block', fontWeight: 400 }}>
                        {formatMoney(shownToPay)} to pay{shownUnpaid.some((b) => b.wht > 0) ? ', after withholding tax' : ''}
                      </span>
                    )}
                  </td>
                </tr>
              </tfoot>
            )}
          </table>
        </div>
      )}
    </main>
  );
}

/**
 * Withholding tax whose date to KRA has passed. Axyon doesn't record paying KRA yet, so it can't
 * say paid or late: it says when it was due and asks for a check (Fable review of PR 19, N1).
 */
function whtPastText(past: SpendSummary['whtPast']): string {
  const dates = past.map((w) => `${formatDate(w.dueDate)} (${formatMoney(w.amount)})`);
  const list = dates.length === 1 ? dates[0] : `${dates.slice(0, -1).join(', ')} and ${dates[dates.length - 1]}`;
  return `Withholding tax kept back from suppliers was due to KRA on ${list}. Axyon doesn't record payments to KRA yet: check on iTax that ${past.length === 1 ? 'it was' : 'each was'} paid.`;
}
