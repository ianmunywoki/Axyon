'use client';

import { FileText, List, Plus, Search } from 'lucide-react';
import Link from 'next/link';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { ErrorNote } from '@/components/ErrorNote';
import { useCompany } from '@/components/Shell';
import { SalesTabs } from '@/components/SalesTabs';
import { SortTh } from '@/components/SortTh';
import { StatusChip } from '@/components/StatusChip';
import { invoiceInPick, invoiceLit, invoicePickLabel, isUnpaid, lateDays, Lifelines } from '@/components/viz/Lifelines';
import { PickChip } from '@/components/viz/VizFrame';
import type { InvoiceSummary } from '@/lib/api';
import { invoiceStatusRank } from '@/lib/labels';
import { type Pick, useLinked, useReducedMotion } from '@/lib/linked';
import { formatDate, formatMoney, todayIso } from '@/lib/money';
import { type Column, useRowMotion, useSort } from '@/lib/sort';
import { useApi } from '@/lib/useApi';

const COLUMNS: Record<'number' | 'client' | 'issued' | 'due' | 'status' | 'amount' | 'owed', Column<InvoiceSummary>> = {
  number: { value: (i) => i.number },
  client: { value: (i) => i.client },
  issued: { value: (i) => i.issueDate, first: 'desc' },
  due: { value: (i) => i.dueDate, first: 'desc' },
  status: { value: (i) => invoiceStatusRank(i.status, i.daysOverdue > 0) },
  amount: { value: (i) => i.gross, first: 'desc' },
  owed: { value: (i) => i.outstanding, first: 'desc' },
};

const FILTERS = [
  { value: '', label: 'All' },
  { value: 'open', label: 'Unpaid' },
  { value: 'overdue', label: 'Overdue' },
  { value: 'paid', label: 'Paid' },
];

export default function InvoicesPage() {
  return (
    <Suspense fallback={<main className="page muted">Loading…</main>}>
      <Invoices />
    </Suspense>
  );
}

function Invoices() {
  const { companyId } = useParams<{ companyId: string }>();
  const router = useRouter();
  const params = useSearchParams();
  const { can } = useCompany();
  const [status, setStatus] = useState(params.get('status') === 'issued' ? 'open' : params.get('status') ?? '');
  const [q, setQ] = useState('');
  // One request; filters, search and the summary all come from the same list, so they always agree.
  const { data: all, error, loading } = useApi<InvoiceSummary[]>(`/v1/companies/${companyId}/invoices?limit=500`);
  // The visual and the table share one hover and one pick (kept in the address as ?pick=).
  const linked = useLinked();
  const { hover, setHover, setPick } = linked;
  // Only picks this page knows (one invoice, or every overdue one); anything else in the address is ignored.
  const pick = linked.pick && (linked.pick.kind === 'invoice' || linked.pick.kind === 'overdue') ? linked.pick : null;
  const reduce = useReducedMotion();
  const today = todayIso();
  const pickedHere = useRef(false);

  const open = (all ?? []).filter(isUnpaid);
  const overdue = open.filter((i) => lateDays(i, today) > 0);
  const data = useMemo(() => {
    // A pick from the visual narrows first; the filters and search then apply as usual.
    let list = (all ?? []).filter((i) => invoiceInPick(i, pick, today));
    if (status === 'open') list = list.filter((i) => i.outstanding > 0 && i.status !== 'void');
    if (status === 'overdue') list = list.filter((i) => i.daysOverdue > 0);
    if (status === 'paid') list = list.filter((i) => i.status === 'paid');
    if (status === 'credited') list = list.filter((i) => i.status === 'credited');
    const needle = q.trim().toLowerCase();
    if (needle) list = list.filter((i) => [i.number, i.client, i.clientCode ?? ''].some((s) => s.toLowerCase().includes(needle)));
    return list;
  }, [all, status, q, pick, today]);
  const { sorted, sort, toggle } = useSort('invoices', data, COLUMNS, { key: 'number', dir: 'desc' });
  const body = useRef<HTMLTableSectionElement>(null);
  useRowMotion(body, sorted.map((i) => i.id).join());
  const base = `/c/${companyId}/invoices`;

  // Picking in the visual shows that invoice (or group) whatever the filters were, and brings
  // the first matching row into view if it is below the fold.
  const choose = (p: Pick | null) => {
    const same = !!p && !!pick && p.kind === pick.kind && p.id === pick.id;
    if (p && !same) {
      setStatus('');
      setQ('');
      pickedHere.current = true;
    }
    setPick(p);
  };
  useEffect(() => {
    if (!pickedHere.current) return;
    pickedHere.current = false;
    body.current?.querySelector('tr')?.scrollIntoView({ block: 'nearest', behavior: reduce ? 'auto' : 'smooth' });
  }, [pick, reduce]);

  return (
    <main className="page page-narrow">
      <SalesTabs companyId={companyId} />
      <div className="row-between">
        <h1 className="title">Invoices</h1>
        <div className="row">
          <Link className="btn btn-ghost" href={`${base}/services`}><List size={16} aria-hidden /> Services list</Link>
          {can('invoices:create') && (
            <Link className="btn btn-primary" href={`${base}/new`}>
              <Plus size={18} aria-hidden /> New invoice
            </Link>
          )}
        </div>
      </div>

      <p className="lead">
        {all ? (
          open.length === 0 ? 'Every invoice is paid.' : (
            <>
              Clients owe <b className="figure" style={{ color: 'var(--ink)' }}>{formatMoney(open.reduce((t, i) => t + i.outstanding, 0))}</b> on {open.length} invoice{open.length === 1 ? '' : 's'}
              {overdue.length > 0 ? <>; <b className="figure" style={{ color: 'var(--critical)' }}>{formatMoney(overdue.reduce((t, i) => t + i.outstanding, 0))}</b> is overdue.</> : '.'}
            </>
          )
        ) : ' '}
      </p>

      {all && (
        <Lifelines
          invoices={all}
          today={today}
          base={base}
          linked={linked}
          onPick={choose}
          newHref={can('invoices:create') && all.length > 0 ? `${base}/new` : undefined}
        />
      )}

      <div className="row-between">
        <div className="segmented" role="group" aria-label="Filter invoices">
          {FILTERS.map((f) => (
            <button key={f.value} aria-pressed={status === f.value} onClick={() => setStatus(f.value)}>
              {f.label}
              {f.value === 'overdue' && overdue.length > 0 && <span className="count">{overdue.length}</span>}
            </button>
          ))}
        </div>
        <div className="combo-input search">
          <Search size={16} aria-hidden className="muted" />
          <input className="input" aria-label="Search invoices" placeholder="Number, client or client ID" value={q} onChange={(e) => setQ(e.target.value)} />
        </div>
      </div>

      <ReviewPayments companyId={companyId} />
      <ErrorNote message={error} />
      <PickChip pick={pick} label={invoicePickLabel(pick, all)} onClear={() => setPick(null)} />

      {data.length === 0 && !loading ? (
        <div className="card empty">
          <FileText size={24} aria-hidden className="muted" />
          <p className="heading">{status || q || pick ? 'Nothing matches' : 'No invoices yet'}</p>
          {!status && !q && !pick && <p className="muted">Issue your first invoice. Axyon works out the VAT and posts it to your books.</p>}
          {!status && !q && !pick && can('invoices:create') && <Link className="btn btn-primary" href={`${base}/new`}>New invoice</Link>}
        </div>
      ) : (
        <div className="table-wrap">
          <table className="table" aria-busy={loading}>
            <thead>
              <tr>
                <SortTh k="number" sort={sort} onSort={toggle}>Number</SortTh>
                <SortTh k="client" sort={sort} onSort={toggle}>Client</SortTh>
                <SortTh k="issued" sort={sort} onSort={toggle}>Issued</SortTh>
                <SortTh k="due" sort={sort} onSort={toggle}>Due</SortTh>
                <SortTh k="status" sort={sort} onSort={toggle}>Status</SortTh>
                <SortTh k="amount" sort={sort} onSort={toggle} num>Amount</SortTh>
                <SortTh k="owed" sort={sort} onSort={toggle} num>Still owed</SortTh>
              </tr>
            </thead>
            <tbody ref={body}>
              {sorted.map((inv) => (
                <tr
                  key={inv.id}
                  data-key={inv.id}
                  className="link"
                  data-hot={invoiceLit(inv, hover, today) ? '' : undefined}
                  onClick={() => router.push(`${base}/${inv.id}`)}
                  onMouseEnter={() => setHover(inv.id)}
                  onMouseLeave={() => setHover(null)}
                  onFocus={() => setHover(inv.id)}
                  onBlur={() => setHover(null)}
                >
                  <td className="mono"><Link href={`${base}/${inv.id}`}>{inv.number}</Link></td>
                  <td>
                    {inv.client}
                    {inv.clientCode && <span className="code" style={{ display: 'block' }}>{inv.clientCode}</span>}
                  </td>
                  <td>{formatDate(inv.issueDate)}</td>
                  <td>
                    {formatDate(inv.dueDate)}
                    {inv.daysOverdue > 0 && <span className="small" style={{ display: 'block', color: 'var(--critical)' }}>{inv.daysOverdue} day{inv.daysOverdue === 1 ? '' : 's'} late</span>}
                  </td>
                  <td><StatusChip status={inv.status} /></td>
                  <td className="num figure">{formatMoney(inv.gross)}</td>
                  <td className="num figure" style={{ color: inv.outstanding === 0 ? 'var(--ink-muted)' : undefined }}>{inv.outstanding === 0 ? '–' : formatMoney(inv.outstanding)}</td>
                </tr>
              ))}
            </tbody>
            {sorted.length > 1 && (
              <tfoot>
                <tr>
                  <td colSpan={6}>Still owed on these {sorted.length} invoices</td>
                  <td className="num figure">{formatMoney(sorted.reduce((t, i) => t + i.outstanding, 0))}</td>
                </tr>
              </tfoot>
            )}
          </table>
        </div>
      )}
    </main>
  );
}

/** Online payments that arrived but didn't match, or were already recorded: nothing was posted for them. */
function ReviewPayments({ companyId }: { companyId: string }) {
  const { can } = useCompany();
  const { data } = useApi<{ id: string; provider: string; reference: string; amount: number; detail: Record<string, unknown>; invoice: { id: string; number: string }; client: string }[]>(
    can('payments:view') ? `/v1/companies/${companyId}/payments/review` : null,
  );
  if (!data || data.length === 0) return null;
  return (
    <section className="alert alert-critical" role="note" style={{ display: 'grid', gap: 8, color: 'var(--ink)' }}>
      <b>Online payments to check</b>
      {data.map((p) => (
        <div key={p.id} className="row small" style={{ gap: 8, flexWrap: 'wrap' }}>
          <span className="mono">{p.provider === 'mpesa' ? 'M-Pesa' : 'Paystack'} {p.reference}</span>
          <span>· {p.client} · <Link href={`/c/${companyId}/invoices/${p.invoice.id}`} className="mono">{p.invoice.number}</Link></span>
          <span className="muted">· {String(p.detail.reason ?? (p.detail.paystack ? 'amount or currency differed from what was asked' : 'needs a look'))}. Nothing was posted; check it in your {p.provider === 'mpesa' ? 'M-Pesa' : 'Paystack'} account, then record it by hand if it’s real.</span>
        </div>
      ))}
    </section>
  );
}
