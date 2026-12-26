'use client';

import { FileSignature, Plus, Search } from 'lucide-react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ErrorNote } from '@/components/ErrorNote';
import { SalesTabs } from '@/components/SalesTabs';
import { useCompany } from '@/components/Shell';
import { SortTh } from '@/components/SortTh';
import { StatusChip } from '@/components/StatusChip';
import { DecisionLine, quoteInPick, quoteLit, quotePickLabel } from '@/components/viz/DecisionLine';
import { plural } from '@/components/viz/salesKit';
import { PickChip } from '@/components/viz/VizFrame';
import type { QuoteSummary } from '@/lib/api';
import { QUOTE_RANK } from '@/lib/labels';
import { type Pick, pickMatches, useCheckedPick, useLinked, useReducedMotion } from '@/lib/linked';
import '@/app/dollars.css';
import { own } from '@/lib/dollars';
import { formatDate, formatMoney, todayIso } from '@/lib/money';
import { type Column, useRowMotion, useSort } from '@/lib/sort';
import { useApi } from '@/lib/useApi';
import { ClientFilterChip } from '@/components/Connected';
import { useClientFilter } from '@/lib/clientFilter';


const COLUMNS: Record<'number' | 'client' | 'date' | 'expiry' | 'status' | 'amount', Column<QuoteSummary>> = {
  number: { value: (x) => x.number },
  client: { value: (x) => x.client },
  date: { value: (x) => x.issueDate, first: 'desc' },
  expiry: { value: (x) => x.expiryDate, first: 'desc' },
  status: { value: (x) => QUOTE_RANK[x.status] },
  amount: { value: (x) => x.gross, first: 'desc' },
};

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
  const { data: loadedAll, error, loading } = useApi<QuoteSummary[]>(`/v1/companies/${companyId}/quotes`);
  // From a client's page: only that client's quotes (?client=), in the visual and the table alike.
  const clientFilter = useClientFilter(loadedAll, (x) => x.clientId, (x) => x.client);
  const all = clientFilter.rows;
  const base = `/c/${companyId}/quotes`;
  const today = todayIso();
  // The visual and the table share one hover and one pick (kept in the address as ?pick=).
  const linked = useLinked();
  const { hover, setHover, setPick } = linked;
  // Only picks this page knows (one quote, or a zone); anything else in the address is ignored.
  const pick = linked.pick && (linked.pick.kind === 'quote' || linked.pick.kind === 'zone') ? linked.pick : null;
  const reduce = useReducedMotion();
  useCheckedPick(linked, !!all, (p) => pickMatches(p, ['quote', 'zone'], all ?? [], (k, x) => quoteInPick(x, k)));
  // The list stops at the newest 500 quotes: past that, the figures say what they count.
  const cut = !!all && all.length >= 500;
  const pickedHere = useRef(false);

  const open = (all ?? []).filter((x) => x.status === 'open');
  const accepted = (all ?? []).filter((x) => x.status === 'accepted');

  const data = useMemo(() => {
    // A pick from the visual narrows first; the filters and search then apply as usual.
    let list = (all ?? []).filter((x) => quoteInPick(x, pick));
    if (status === 'closed') list = list.filter((x) => x.status === 'declined' || x.status === 'expired');
    else if (status) list = list.filter((x) => x.status === status);
    const needle = q.trim().toLowerCase();
    if (needle) list = list.filter((x) => [x.number, x.client, x.clientCode ?? ''].some((s) => s.toLowerCase().includes(needle)));
    return list;
  }, [all, status, q, pick]);
  const { sorted, sort, toggle } = useSort('quotes', data, COLUMNS, { key: 'number', dir: 'desc' });
  const body = useRef<HTMLTableSectionElement>(null);
  useRowMotion(body, sorted.map((x) => x.id).join());

  // Picking in the visual shows that quote (or zone) whatever the filters were, and brings the
  // first matching row into view if it is below the fold.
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
        <h1 className="title">Quotes</h1>
        {can('invoices:create') && (
          <Link className="btn btn-primary" href={`${base}/new`}><Plus size={18} aria-hidden /> New quote</Link>
        )}
      </div>
      <ClientFilterChip filter={clientFilter} />

      <p className="lead">
        {all && all.length > 0 ? (
          <>
            {open.length > 0 ? (
              <>{plural(open.length, 'quote')} worth <b className="figure" style={{ color: 'var(--ink)' }}>{formatMoney(open.reduce((t, x) => t + x.gross, 0))}</b> {open.length === 1 ? 'is' : 'are'} waiting for an answer</>
            ) : 'No quote is waiting for an answer'}
            {accepted.length > 0 ? (
              <>; <b className="figure" style={{ color: 'var(--success)' }}>{formatMoney(accepted.reduce((t, x) => t + x.gross, 0))}</b> is accepted and not yet invoiced.</>
            ) : '.'}
          </>
        ) : '\u00a0'}
      </p>
      {cut && <p className="small muted" role="note" style={{ marginTop: -8 }}>Counted from the newest 500 quotes; older ones aren’t included above or on the line below.</p>}

      {all && (
        <DecisionLine
          quotes={all}
          today={today}
          base={`/c/${companyId}`}
          linked={linked}
          onPick={choose}
          canCreate={can('invoices:create')}
          newHref={can('invoices:create') && all.length > 0 ? `${base}/new` : undefined}
        />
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
      <PickChip pick={pick} label={quotePickLabel(pick, all)} onClear={() => setPick(null)} />

      {data.length === 0 && !loading ? (
        <div className="card empty">
          <FileSignature size={24} aria-hidden className="muted" />
          <p className="heading">{status || q || pick ? 'Nothing matches' : 'No quotes yet'}</p>
          {!status && !q && !pick && <p className="muted">Send a quote first; when the client accepts, it becomes an invoice in one step.</p>}
          {!status && !q && !pick && can('invoices:create') && <Link className="btn btn-primary" href={`${base}/new`}>New quote</Link>}
          {(status || q || pick) && <button type="button" className="btn" onClick={() => { setStatus(''); setQ(''); setPick(null); }}>Show every quote</button>}
        </div>
      ) : (
        <div className="table-wrap">
          <table className="table" aria-busy={loading}>
            <thead>
              <tr>
                <SortTh k="number" sort={sort} onSort={toggle}>Number</SortTh>
                <SortTh k="client" sort={sort} onSort={toggle}>Client</SortTh>
                <SortTh k="date" sort={sort} onSort={toggle}>Date</SortTh>
                <SortTh k="expiry" sort={sort} onSort={toggle}>Valid until</SortTh>
                <SortTh k="status" sort={sort} onSort={toggle}>Status</SortTh>
                <SortTh k="amount" sort={sort} onSort={toggle} num>Amount</SortTh>
              </tr>
            </thead>
            <tbody ref={body}>
              {sorted.map((x) => {
                const left = daysBetween(today, x.expiryDate);
                return (
                  <tr
                    key={x.id}
                    data-key={x.id}
                    className="link"
                    data-hot={quoteLit(x, hover) ? '' : undefined}
                    onClick={() => router.push(`${base}/${x.id}`)}
                    onMouseEnter={() => setHover(x.id)}
                    onMouseLeave={() => setHover(null)}
                    onFocus={() => setHover(x.id)}
                    onBlur={() => setHover(null)}
                  >
                    <td className="mono"><Link href={`${base}/${x.id}`}>{x.number}</Link></td>
                    <td>{x.client}{x.clientCode && <span className="code" style={{ display: 'block' }}>{x.clientCode}</span>}</td>
                    <td>{formatDate(x.issueDate)}</td>
                    <td>
                      {formatDate(x.expiryDate)}
                      {x.status === 'open' && left <= 7 && <span className="small" style={{ display: 'block', color: 'var(--warning-ink)' }}>{left === 0 ? 'Last day' : `${left} day${left === 1 ? '' : 's'} left`}</span>}
                    </td>
                    <td><StatusChip status={x.status} quote /></td>
                    <td className="num figure">{own(x.gross, x.foreign?.gross)}{x.foreign && <span className="fx-beside">{formatMoney(x.gross)}</span>}</td>
                  </tr>
                );
              })}
            </tbody>
            {sorted.length > 1 && (
              <tfoot>
                <tr>
                  <td colSpan={5}>Total of these {sorted.length} quotes</td>
                  <td className="num figure">{formatMoney(sorted.reduce((t, x) => t + x.gross, 0))}</td>
                </tr>
              </tfoot>
            )}
          </table>
        </div>
      )}
    </main>
  );
}
