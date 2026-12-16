'use client';

import { FileText, List, Plus, Search } from 'lucide-react';
import Link from 'next/link';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { ErrorNote } from '@/components/ErrorNote';
import { PaymentSheet, sheetInvoiceFrom, usePaystackOn, type SheetInvoice } from '@/components/PaymentSheet';
import { useCompany } from '@/components/Shell';
import { SalesTabs } from '@/components/SalesTabs';
import { SortTh } from '@/components/SortTh';
import { StatusChip } from '@/components/StatusChip';
import { INVOICE_PICKS, invoiceInPick, invoiceLit, invoicePickLabel, isUnpaid, lateDays, Lifelines } from '@/components/viz/Lifelines';
import { PickChip } from '@/components/viz/VizFrame';
import { api, ApiError, type InvoiceDetail, type InvoicesTotals, type InvoiceSummary } from '@/lib/api';
import { invoiceStatusRank } from '@/lib/labels';
import { type Pick, pickMatches, useCheckedPick, useLinked, useReducedMotion } from '@/lib/linked';
import { formatDate, formatMoney, todayIso } from '@/lib/money';
import { mergeById } from '@/lib/recents';
import { type Column, useRowMotion, useSort } from '@/lib/sort';
import { useApi } from '@/lib/useApi';
import { PageSkeleton } from '@/components/Skeleton';
import { ClientFilterChip } from '@/components/Connected';
import { useClientParam } from '@/lib/clientFilter';

const COLUMNS: Record<'number' | 'client' | 'issued' | 'due' | 'status' | 'amount' | 'owed', Column<InvoiceSummary>> = {
  number: { value: (i) => i.number },
  client: { value: (i) => i.client },
  issued: { value: (i) => i.issueDate, first: 'desc' },
  due: { value: (i) => i.dueDate, first: 'desc' },
  status: { value: (i) => invoiceStatusRank(i.status, i.daysOverdue > 0) },
  amount: { value: (i) => i.gross, first: 'desc' },
  owed: { value: (i) => i.outstanding, first: 'desc' },
};

/** The list request stops at this many invoices, newest first (the API's own limit). */
const LIST_LIMIT = 500;
/** Every unpaid invoice is loaded as well, oldest due date first, up to this many. */
const OPEN_LIMIT = 5000;

const FILTERS = [
  { value: '', label: 'All' },
  { value: 'open', label: 'Unpaid' },
  { value: 'overdue', label: 'Overdue' },
  { value: 'paid', label: 'Paid' },
];

export default function InvoicesPage() {
  return (
    <Suspense fallback={<PageSkeleton />}>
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
  // The list stops at the newest 500. So the headline comes from the server's totals over every
  // invoice, and every unpaid invoice is loaded as well (oldest due first), so the visual and the
  // Unpaid and Overdue filters never miss one. Older paid invoices are found by searching.
  // From a client's page (?client=): that client's invoices, asked of the server, so none is left out
  // by the 500 limit. The headline then adds up that client's invoices instead of the company's.
  const clientParam = useClientParam();
  const forClient = clientParam.clientId ? `&clientId=${clientParam.clientId}` : '';
  const { data: all, error, loading } = useApi<InvoiceSummary[]>(clientParam.ready ? `/v1/companies/${companyId}/invoices?limit=${LIST_LIMIT}${forClient}` : null);
  const { data: unpaidList, error: unpaidError } = useApi<InvoiceSummary[]>(clientParam.ready ? `/v1/companies/${companyId}/invoices?status=open&limit=${OPEN_LIMIT}${forClient}` : null);
  const { data: serverTotals, error: totalsError } = useApi<InvoicesTotals>(clientParam.ready && !clientParam.clientId ? `/v1/companies/${companyId}/invoices/summary` : null);
  const clientFilter = { ...clientParam, name: clientParam.clientId ? all?.find((i) => i.clientId?.toLowerCase() === clientParam.clientId)?.client ?? null : null };
  // The visual and the table share one hover and one pick (kept in the address as ?pick=).
  const linked = useLinked();
  const { hover, setHover, setPick } = linked;
  // Only picks this page knows (one invoice, or every overdue one); anything else in the address is ignored.
  const pick = linked.pick && (INVOICE_PICKS as readonly string[]).includes(linked.pick.kind) ? linked.pick : null;
  const reduce = useReducedMotion();
  const today = todayIso();
  const pickedHere = useRef(false);

  // Past the newest 500, what is typed in the search is also looked for on the server.
  const cut = !!all && all.length >= LIST_LIMIT;
  const typed = q.trim();
  const [found, setFound] = useState<{ q: string; rows: InvoiceSummary[] } | null>(null);
  useEffect(() => {
    if (!cut || typed.length < 2) return setFound(null);
    let live = true;
    const t = setTimeout(() => {
      api<InvoiceSummary[]>(`/v1/companies/${companyId}/invoices?q=${encodeURIComponent(typed)}&limit=${LIST_LIMIT}${forClient}`)
        .then((r) => { if (live) setFound({ q: typed, rows: r }); })
        .catch(() => undefined);
    }, 250);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [cut, typed, companyId, forClient]);

  // Everything loaded: the newest 500, every unpaid invoice, and (when searching) older matches.
  const loaded = useMemo(() => {
    if (!all) return undefined;
    const base = mergeById(all, unpaidList ?? []);
    return found && found.q === typed ? mergeById(base, found.rows) : base;
  }, [all, unpaidList, found, typed]);
  const open = unpaidList ?? (all ?? []).filter(isUnpaid);
  const overdue = open.filter((i) => lateDays(i, today) > 0);
  // Should the totals fail to load, every unpaid invoice is still here to add up.
  const totals: InvoicesTotals | undefined = serverTotals ?? ((totalsError || clientParam.clientId) && unpaidList && all
    ? {
        invoices: all.length,
        unpaid: open.length,
        owed: open.reduce((t, i) => t + i.outstanding, 0),
        overdueCount: overdue.length,
        overdue: overdue.reduce((t, i) => t + i.outstanding, 0),
      }
    : undefined);
  // Not listed: older invoices that are neither unpaid nor found by a search.
  const notListed = serverTotals && all ? Math.max(0, serverTotals.invoices - mergeById(all, unpaidList ?? []).length) : 0;
  useCheckedPick(linked, !!all && !!unpaidList, (p) => pickMatches(p, INVOICE_PICKS, loaded ?? [], (k, i) => invoiceInPick(i, k, today)));

  const data = useMemo(() => {
    // A pick from the visual narrows first; the filters and search then apply as usual.
    let list = (loaded ?? []).filter((i) => invoiceInPick(i, pick, today));
    if (status === 'open') list = list.filter((i) => i.outstanding > 0 && i.status !== 'void');
    if (status === 'overdue') list = list.filter((i) => i.daysOverdue > 0);
    if (status === 'paid') list = list.filter((i) => i.status === 'paid');
    if (status === 'credited') list = list.filter((i) => i.status === 'credited');
    const needle = q.trim().toLowerCase();
    if (needle) list = list.filter((i) => [i.number, i.client, i.clientCode ?? ''].some((s) => s.toLowerCase().includes(needle)));
    return list;
  }, [loaded, status, q, pick, today]);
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
      <ClientFilterChip filter={clientFilter} />

      <p className="lead">
        {totals ? (
          totals.unpaid === 0 ? 'Every invoice is paid.' : (
            <>
              Clients owe <b className="figure" style={{ color: 'var(--ink)' }}>{formatMoney(totals.owed)}</b> on {totals.unpaid} invoice{totals.unpaid === 1 ? '' : 's'}
              {totals.overdueCount > 0 ? <>; <b className="figure" style={{ color: 'var(--critical)' }}>{formatMoney(totals.overdue)}</b> is overdue.</> : '.'}
            </>
          )
        ) : ' '}
      </p>

      {/* Said, not swallowed: without this list the chart is missing and the filters see only the newest invoices (Fable PR 19, N3). */}
      {all && unpaidError && <ErrorNote message={`The unpaid invoices didn't load, so the chart is hidden and the Unpaid and Overdue filters look only at the newest ${LIST_LIMIT}. Reload the page to try again.`} />}

      {all && unpaidList && (
        <Lifelines
          invoices={unpaidList}
          outOf={totals?.unpaid}
          today={today}
          base={base}
          linked={linked}
          onPick={choose}
          canSend={can('invoices:create')}
          newHref={can('invoices:create') && all.length > 0 ? `${base}/new` : undefined}
        />
      )}

      <div className="row-between">
        <div className="segmented" role="group" aria-label="Filter invoices">
          {FILTERS.map((f) => (
            <button key={f.value} aria-pressed={status === f.value} onClick={() => setStatus(f.value)}>
              {f.label}
              {f.value === 'overdue' && overdue.length > 0 && <span className="count">{totals?.overdueCount ?? overdue.length}</span>}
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
      <PickChip pick={pick} label={invoicePickLabel(pick, loaded)} onClear={() => setPick(null)} />
      {notListed > 0 && (status === '' || status === 'paid') && !pick && (
        <p className="small muted" role="note">
          Showing the newest {LIST_LIMIT} invoices and every unpaid one. {notListed.toLocaleString('en-KE')} older paid invoice{notListed === 1 ? ' isn’t' : 's aren’t'} listed here: search by number or client to find {notListed === 1 ? 'it' : 'them'}.
        </p>
      )}

      {data.length === 0 && !loading ? (
        <div className="card empty">
          <FileText size={24} aria-hidden className="muted" />
          <p className="heading">{status || q || pick ? 'Nothing matches' : 'No invoices yet'}</p>
          {!status && !q && !pick && <p className="muted">Issue your first invoice. Axyon works out the VAT and posts it to your books.</p>}
          {!status && !q && !pick && can('invoices:create') && <Link className="btn btn-primary" href={`${base}/new`}>New invoice</Link>}
          {(status || q || pick) && <button type="button" className="btn" onClick={() => { setStatus(''); setQ(''); setPick(null); }}>Show every invoice</button>}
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
  const { data, reload } = useApi<{ id: string; provider: string; reference: string; code: string | null; amount: number; detail: Record<string, unknown>; invoice: { id: string; number: string }; client: string }[]>(
    can('payments:view') ? `/v1/companies/${companyId}/payments/review` : null,
  );
  const paystack = usePaystackOn(companyId, can('payments:create'));
  const [recording, setRecording] = useState<{ invoice: SheetInvoice; amount: number; code: string | null; provider: string } | null>(null);
  const [dismissing, setDismissing] = useState<string | null>(null);
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  if (!data || data.length === 0) return null;
  const record = async (p: (typeof data)[number]) => {
    setError(null);
    try {
      const inv = await api<InvoiceDetail>(`/v1/companies/${companyId}/invoices/${p.invoice.id}`);
      if (inv.outstanding <= 0) return setError(`${inv.number} is already paid in full. If the money is not in your account, choose “Nothing to record”.`);
      setRecording({ invoice: sheetInvoiceFrom(inv), amount: Math.min(p.amount, inv.outstanding), code: p.code, provider: p.provider });
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'The invoice could not be opened.');
    }
  };
  return (
    <section className="alert alert-critical" role="note" style={{ display: 'grid', gap: 8, color: 'var(--ink)' }}>
      <b>Online payments to check</b>
      <ErrorNote message={error} />
      {data.map((p) => (
        <div key={p.id} className="row small" style={{ gap: 8, flexWrap: 'wrap' }}>
          <span className="mono">{p.provider === 'mpesa' ? 'M-Pesa' : 'Paystack'} {p.code ?? p.reference}</span>
          <span>· {p.client} · <Link href={`/c/${companyId}/invoices/${p.invoice.id}`} className="mono">{p.invoice.number}</Link></span>
          <span className="muted">· {String(p.detail.reason ?? (p.detail.paystack ? 'amount or currency differed from what was asked' : 'needs a look'))}. Nothing was posted; check it in your {p.provider === 'mpesa' ? 'M-Pesa' : 'Paystack'} account.</span>
          {can('payments:create') && (
            <span className="row" style={{ gap: 6 }}>
              <button className="btn btn-sm" onClick={() => void record(p)}>Record it</button>
              <button className="btn btn-sm btn-ghost" onClick={() => { setReason(''); setDismissing(p.id); }}>Nothing to record</button>
            </span>
          )}
        </div>
      ))}
      {recording && (
        <PaymentSheet
          companyId={companyId}
          invoice={recording.invoice}
          initial={{ amount: recording.amount, ...(recording.code ? { reference: recording.code } : {}), channel: recording.provider === 'mpesa' ? 'mpesa' : 'paystack' }}
          paystack={paystack}
          onClose={() => setRecording(null)}
          onRecorded={() => reload()}
        />
      )}
      {dismissing && (
        <ConfirmDialog
          title="Nothing to record?"
          body={
            <>
              Use this when the money is not in your {data.find((x) => x.id === dismissing)?.provider === 'mpesa' ? 'M-Pesa' : 'Paystack'} account. It leaves this list and nothing is posted.{' '}
              <label className="field" style={{ marginTop: 10 }}>
                <span className="label">Why</span>
                <input className="input" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Not in our M-Pesa statement" />
              </label>
            </>
          }
          confirm="Close it"
          onCancel={() => setDismissing(null)}
          onConfirm={async () => {
            try {
              await api(`/v1/companies/${companyId}/payments/review/${dismissing}/dismiss`, { method: 'POST', body: { reason: reason.trim() } });
              setDismissing(null);
              reload();
            } catch (err) {
              setError(err instanceof ApiError ? err.message : 'It could not be closed.');
              setDismissing(null);
            }
          }}
        />
      )}
    </section>
  );
}
