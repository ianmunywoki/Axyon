'use client';

import { Plus, Search, Wallet } from 'lucide-react';
import Link from 'next/link';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { ErrorNote } from '@/components/ErrorNote';
import { PaymentSheet, usePaystackOn, type SheetInvoice } from '@/components/PaymentSheet';
import { PaystackLine } from '@/components/PaystackLine';
import { Refunds } from '@/components/Refunds';
import { DecidedPayments } from '@/components/DecidedPayments';
import { SalesTabs } from '@/components/SalesTabs';
import { useCompany } from '@/components/Shell';
import { SortTh } from '@/components/SortTh';
import { ARRIVAL_PICKS, Arrivals, receivedInFocus, receivedMatchesPick, receivedPickLabel } from '@/components/viz/Arrivals';
import { PickChip } from '@/components/viz/VizFrame';
import type { InvoicesTotals, InvoiceSummary, ReceivedItem, ReceivedList } from '@/lib/api';
import { CHANNEL_SHORT } from '@/lib/labels';
import { type Linked, useLinked } from '@/lib/linked';
import { formatDate, todayIso } from '@/lib/money';
import { isUnpaid, kes, likelyNext, suggest, type OpenInvoice, type Suggestion } from '@/lib/moneyIn';
import { rovingTarget } from '@/lib/roving';
import { type Column, useRowMotion, useSort } from '@/lib/sort';
import { useApi } from '@/lib/useApi';
import { usePickFilter } from '@/lib/viz/pick';
import { CardSkeleton, PageSkeleton } from '@/components/Skeleton';
import { ClientFilterChip } from '@/components/Connected';
import { useClientFilter } from '@/lib/clientFilter';

const COLUMNS: Record<'date' | 'client' | 'invoice' | 'channel' | 'reference' | 'by' | 'amount', Column<ReceivedItem>> = {
  date: { value: (r) => r.date, first: 'desc' },
  client: { value: (r) => r.client },
  invoice: { value: (r) => r.invoice?.number ?? null },
  channel: { value: (r) => CHANNEL_SHORT[r.channel] },
  reference: { value: (r) => r.reference },
  by: { value: (r) => (r.online ? 'Online' : r.recordedBy) },
  amount: { value: (r) => r.amount, first: 'desc' },
};

const dayLabel = (iso: string, today: string) => {
  const d = new Date(`${iso}T00:00:00Z`);
  const words = d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', ...(iso.slice(0, 4) === today.slice(0, 4) ? {} : { year: 'numeric' }), timeZone: 'UTC' });
  return iso === today ? `Today · ${words}` : words;
};

export default function MoneyInPage() {
  return (
    <Suspense fallback={<PageSkeleton />}>
      <MoneyIn />
    </Suspense>
  );
}

/**
 * Money in (H-021, Option B, part 1): one sentence on what came in and what is still to come, one
 * field for what arrived, the Arrivals picture of the last 30 days, and every payment received, by
 * day. Pasting an M-Pesa message and "To confirm" follow after go-live.
 */
function MoneyIn() {
  const { companyId } = useParams<{ companyId: string }>();
  const router = useRouter();
  const params = useSearchParams();
  const { can } = useCompany();
  const canRecord = can('payments:create') && can('invoices:view');
  const { data: loadedList, error, loading, reload } = useApi<ReceivedList>(`/v1/companies/${companyId}/payments`);
  // From a client's page: only that client's payments (?client=).
  const clientFilter = useClientFilter(loadedList?.items, (r) => r.clientId, (r) => r.client);
  // Arrivals draws from this list, so for one client its 30-day figure is that client's too, and
  // `truncated: false` makes it draw the client's own payments rather than the company's day totals.
  const list = useMemo(() => {
    if (!loadedList || !clientFilter.clientId) return loadedList;
    const items = clientFilter.rows ?? [];
    const { from, to } = loadedList.arrivals;
    const last30 = items.filter((r) => !r.reversed && r.date >= from && r.date <= to).reduce((t, r) => t + r.amount, 0);
    return { ...loadedList, items, total: items.length, truncated: false, last30 };
  }, [loadedList, clientFilter.clientId, clientFilter.rows]);
  const clientTotal = (list?.items ?? []).filter((r) => !r.reversed).reduce((t, r) => t + r.amount, 0);
  const clientBack = (list?.givenBack.items ?? []).filter((r) => r.clientId === clientFilter.clientId).reduce((t, r) => t + r.amount, 0);
  const { data: unpaid, error: unpaidError, reload: reloadUnpaid } = useApi<InvoiceSummary[]>(can('invoices:view') ? `/v1/companies/${companyId}/invoices?status=open&limit=5000` : null);
  const { data: totals, reload: reloadTotals } = useApi<InvoicesTotals>(can('invoices:view') ? `/v1/companies/${companyId}/invoices/summary` : null);
  const paystack = usePaystackOn(companyId, canRecord);
  const [sheet, setSheet] = useState<{ invoice: SheetInvoice; amount?: number } | null>(null);
  const [q, setQ] = useState('');
  const field = useRef<HTMLInputElement>(null);
  const today = todayIso();
  const base = `/c/${companyId}`;
  // Arrivals and the Received table share one pick: a payment, a day, a week or a way of paying.
  const linked = useLinked();

  // "Record a payment" from the command bar (N then P) lands here, ready to type.
  useEffect(() => {
    if (params.get('record') !== '1') return;
    field.current?.focus();
    router.replace(`${base}/money-in`, { scroll: false });
  }, [params, router, base]);

  const open = useMemo(() => (unpaid ?? []).filter(isUnpaid) as OpenInvoice[], [unpaid]);
  const found = useMemo(() => suggest(q, open), [q, open]);
  const next = useMemo(() => likelyNext(open), [open]);

  const openSheet = (inv: OpenInvoice, amount?: number) =>
    setSheet({ invoice: { ...inv, expected: inv.expected, lastChannel: inv.lastChannel ?? null }, ...(amount !== undefined ? { amount } : {}) });
  const recorded = () => {
    reload();
    reloadUnpaid();
    reloadTotals();
    setQ('');
  };

  return (
    <main className="page page-narrow">
      <SalesTabs companyId={companyId} />
      <h1 className="title">Money in</h1>
      <ClientFilterChip filter={clientFilter} />
      <p className="lead">
        {list && clientFilter.clientId ? (
          <><b className="figure" style={{ color: 'var(--ink)' }}>{kes(clientTotal)}</b> received from {clientFilter.name ?? 'this client'}{loadedList?.truncated ? ' in the newest payments' : ''}.{clientBack > 0 && <> <b className="figure" style={{ color: 'var(--ink)' }}>{kes(clientBack)}</b> was paid back to them.</>}</>
        ) : list ? (
          <>
            <b className="figure" style={{ color: 'var(--ink)' }}>{kes(list.last30)}</b> came in over the last 30 days.
            {list.givenBack.last30 > 0 && <> <b className="figure" style={{ color: 'var(--ink)' }}>{kes(list.givenBack.last30)}</b> was given back to clients.</>}
            {totals && (totals.owed > 0 ? (
              <> <b className="figure" style={{ color: 'var(--ink)' }}>{kes(totals.owed)}</b> is still to come{totals.overdue > 0 ? <>, and <b className="figure" style={{ color: 'var(--critical)' }}>{kes(totals.overdue)}</b> of it is late.</> : '.'}</>
            ) : ' Nothing is waiting to be paid.')}
          </>
        ) : ' '}
      </p>

      <PaystackLine companyId={companyId} today={today} />

      {canRecord && (
        <section className="card arrived" aria-labelledby="arrived-h">
          <h2 className="heading" id="arrived-h"><label htmlFor="arrived">What arrived?</label></h2>
          <div className="arrived-field">
            <div className="combo-input">
              <Search size={16} aria-hidden className="muted" />
              <input
                ref={field}
                id="arrived"
                className="input"
                autoComplete="off"
                placeholder="Type an amount, a client or an invoice number"
                value={q}
                aria-describedby="arrived-count"
                onChange={(e) => setQ(e.target.value)}
                onKeyDown={(e) => {
                  const top = found.suggestions[0];
                  if (e.key === 'Enter' && top) {
                    e.preventDefault();
                    openSheet(top.invoice, top.amount);
                  }
                  if (e.key === 'ArrowDown') {
                    e.preventDefault();
                    document.querySelector<HTMLButtonElement>('#arrived-list button')?.focus();
                  }
                }}
              />
            </div>
            <button
              className="btn btn-primary"
              onClick={() => {
                const top = found.suggestions[0];
                if (top) openSheet(top.invoice, top.amount);
                else field.current?.focus();
              }}
            >
              <Wallet size={16} aria-hidden /> Record a payment
            </button>
          </div>
          <p id="arrived-count" className="sr-only" aria-live="polite">
            {q.trim() ? `${found.suggestions.length} unpaid invoice${found.suggestions.length === 1 ? '' : 's'} match` : ''}
          </p>
          {!unpaid ? (
            unpaidError ? <ErrorNote message={unpaidError} /> : <p className="small muted">Loading the unpaid invoices…</p>
          ) : q.trim() ? (
            found.suggestions.length ? (
              <Suggestions id="arrived-list" items={found.suggestions} today={today} onPick={(s) => openSheet(s.invoice, s.amount)} />
            ) : (
              <p className="small muted" role="note">
                No unpaid invoice matches {found.amount !== null ? kes(found.amount).replace(/KES\s/, '') : `“${q.trim()}”`}. Check the {found.amount !== null ? 'amount' : 'spelling'}, or choose the invoice below.
              </p>
            )
          ) : open.length === 0 ? (
            <p className="small muted">Nothing is waiting to be paid.{can('invoices:create') && <> <Link href={`${base}/invoices/new`}>New invoice</Link></>}</p>
          ) : null}
          {unpaid && (!q.trim() || found.suggestions.length === 0) && next.length > 0 && (
            <div className="stack" style={{ gap: 4 }}>
              <div className="small muted">{q.trim() ? 'Waiting to be paid' : 'Likely next'}</div>
              <Suggestions
                id={q.trim() ? undefined : 'arrived-list'}
                items={(q.trim() ? likelyNext(open, 8) : next).map((inv) => ({ invoice: inv, amount: inv.expected, kind: 'full', reason: '' }))}
                today={today}
                onPick={(s) => openSheet(s.invoice, s.amount)}
              />
            </div>
          )}
        </section>
      )}

      {!clientFilter.clientId && <DecidedPayments companyId={companyId} onChanged={recorded} />}
      {!clientFilter.clientId && <Refunds onChanged={recorded} />}

      {list && <Arrivals list={list} linked={linked} onPick={linked.setPick} receiptHref={(id) => `${base}/money-in/${id}`} />}

      <Received list={list} loading={loading} error={error} today={today} base={base} canCreateInvoice={can('invoices:create')} linked={linked} />

      {sheet && (
        <PaymentSheet
          companyId={companyId}
          invoice={sheet.invoice}
          {...(sheet.amount !== undefined && sheet.amount !== sheet.invoice.expected ? { initial: { amount: sheet.amount } } : {})}
          paystack={paystack}
          onClose={() => setSheet(null)}
          onRecorded={recorded}
        />
      )}
    </main>
  );
}

/** Invoices a payment could be for: one button each, reachable with Tab and the arrow keys. */
function Suggestions({ id, items, today, onPick }: { id?: string; items: Suggestion[]; today: string; onPick: (s: Suggestion) => void }) {
  return (
    <ul
      className="suggestions"
      id={id}
      onKeyDown={(e) => {
        const buttons = Array.from(e.currentTarget.querySelectorAll('button'));
        const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
        const to = rovingTarget(e.key, at, buttons.length);
        if (at >= 0 && to !== null) {
          e.preventDefault();
          buttons[to]?.focus();
        }
      }}
    >
      {items.map((s) => {
        const inv = s.invoice;
        const late = inv.daysOverdue > 0;
        const when = late ? `${inv.daysOverdue} day${inv.daysOverdue === 1 ? '' : 's'} late` : inv.dueDate === today ? 'due today' : `due ${formatDate(inv.dueDate)}`;
        return (
          <li key={inv.id}>
            <button type="button" className="suggestion" onClick={() => onPick(s)} aria-label={`Record ${kes(s.amount)} for ${inv.number}, ${inv.client}${s.reason ? `: ${s.reason}` : ''}, ${when}`}>
              <span className={`ring${late ? ' late' : ''}`} aria-hidden />
              <span style={{ minWidth: 0 }}>
                <span style={{ fontWeight: 600 }}>{inv.client}</span> <span className="mono small muted">· {inv.number}</span>
                {s.reason && <span className="small muted" style={{ display: 'block' }}>{s.reason}</span>}
              </span>
              <span style={{ textAlign: 'right' }}>
                <span className="figure">{kes(s.amount)}</span>
                <span className="small" style={{ display: 'block', color: late ? 'var(--critical)' : 'var(--ink-muted)' }}>{when}</span>
              </span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}

/** Every payment received, by day: sortable like every table, reversed ones kept and marked. */
function Received({ list, loading, error, today, base, canCreateInvoice, linked }: { list: ReceivedList | undefined; loading: boolean; error: string | null; today: string; base: string; canCreateInvoice: boolean; linked: Linked }) {
  const router = useRouter();
  const [q, setQ] = useState('');
  const { hover, setHover, setPick } = linked;
  const from = list?.arrivals.from ?? '';
  const to = list?.arrivals.to ?? '';
  const picked = usePickFilter(linked, {
    kinds: ARRIVAL_PICKS,
    rows: list?.items,
    matches: (p, r) => receivedMatchesPick(p, r, from, to),
    label: (p) => receivedPickLabel(p, list),
    depends: `${from}|${to}`,
  });
  const rows = useMemo(() => {
    const needle = q.trim().toLowerCase();
    const items = picked.rows ?? [];
    return needle ? items.filter((r) => [r.client, r.invoice?.number ?? 'credit', r.reference ?? '', r.number ?? '', r.clientCode ?? ''].some((s) => s.toLowerCase().includes(needle))) : items;
  }, [picked.rows, q]);
  const { sorted, sort, toggle } = useSort('money-in', rows, COLUMNS, { key: 'date', dir: 'desc' });
  const body = useRef<HTMLTableSectionElement>(null);
  useRowMotion(body, sorted.map((r) => r.id).join());
  const byDay = sort.key === 'date';
  const live = sorted.filter((r) => !r.reversed);

  return (
    <section className="stack" style={{ gap: 12 }} aria-labelledby="received-h">
      <div className="row-between">
        <div className="viz-tools">
          <h2 className="heading" id="received-h">Received</h2>
          <PickChip pick={picked.pick} label={picked.chipLabel} onClear={() => setPick(null)} />
        </div>
        {list && list.items.length > 0 && (
          <div className="combo-input search">
            <Search size={16} aria-hidden className="muted" />
            <input className="input" aria-label="Search payments received" placeholder="Client, invoice or reference" value={q} onChange={(e) => setQ(e.target.value)} />
          </div>
        )}
      </div>
      <ErrorNote message={error} />
      {list?.truncated && <p className="small muted" role="note">Showing the newest {list.items.length.toLocaleString('en-KE')} of {list.total.toLocaleString('en-KE')} payments.</p>}
      {list && list.items.length === 0 ? (
        <div className="card empty">
          <Wallet size={24} aria-hidden className="muted" />
          <p className="heading">No money recorded yet</p>
          <p className="muted">When a client pays, type the amount in “What arrived?” and Axyon finds the invoice.</p>
          {canCreateInvoice && <Link className="btn" href={`${base}/invoices/new`}><Plus size={16} aria-hidden /> New invoice</Link>}
        </div>
      ) : list && sorted.length === 0 ? (
        <p className="muted">{q.trim() ? <>Nothing matches “{q.trim()}”.</> : 'No payments here.'}</p>
      ) : list ? (
        <div className="table-wrap">
          <table className="table" aria-busy={loading}>
            <thead>
              <tr>
                <SortTh k="date" sort={sort} onSort={toggle}>Received</SortTh>
                <SortTh k="client" sort={sort} onSort={toggle}>Client</SortTh>
                <SortTh k="invoice" sort={sort} onSort={toggle}>Invoice</SortTh>
                <SortTh k="channel" sort={sort} onSort={toggle}>Paid by</SortTh>
                <SortTh k="reference" sort={sort} onSort={toggle}>Reference</SortTh>
                <SortTh k="by" sort={sort} onSort={toggle}>Recorded by</SortTh>
                <SortTh k="amount" sort={sort} onSort={toggle} num>Amount</SortTh>
              </tr>
            </thead>
            <tbody ref={body}>
              {sorted.map((r, i) => {
                const newDay = byDay && (i === 0 || sorted[i - 1]!.date !== r.date);
                return [
                  newDay && (
                    <tr key={`day-${r.date}`} className="received-day">
                      <td colSpan={7}>{dayLabel(r.date, today)}</td>
                    </tr>
                  ),
                  <tr key={r.id} data-key={r.id} className={`${r.invoice ? 'link' : ''}${r.reversed ? ' reversed' : ''}`} onClick={r.invoice ? () => router.push(`${base}/money-in/${r.id}`) : undefined}
                    data-hot={receivedInFocus(hover, r, from, to) || undefined}
                    onPointerEnter={(e) => { if (e.pointerType !== 'touch') setHover(r.id); }} onPointerLeave={() => setHover(null)}>
                    <td>{formatDate(r.date)}</td>
                    <td>
                      {r.client}
                      {r.clientCode && <span className="code" style={{ display: 'block' }}>{r.clientCode}</span>}
                    </td>
                    <td className={r.invoice ? 'mono' : 'muted'}>{r.invoice ? <Link href={`${base}/invoices/${r.invoice.id}`} onClick={(e) => e.stopPropagation()}>{r.invoice.number}</Link> : 'Kept as credit'}</td>
                    <td>{CHANNEL_SHORT[r.channel]}</td>
                    <td className="mono">
                      {r.invoice ? <Link href={`${base}/money-in/${r.id}`} style={{ color: 'inherit' }}>{r.reference ?? '–'}</Link> : r.reference ?? '–'}
                      {!r.reversed && r.arrival && r.arrival.invoices > 1 && (
                        <span className="small muted" style={{ display: 'block' }}>One payment of {kes(r.arrival.amount)} for {r.arrival.invoices} invoices</span>
                      )}
                    </td>
                    <td>{r.online ? <span className="muted">Online</span> : r.recordedBy ?? <span className="muted">–</span>}</td>
                    <td className="num">
                      <span className="figure">{kes(r.amount)}</span>
                      {r.reversed && <span className="small" style={{ display: 'block', color: 'var(--critical)' }}>Reversed</span>}
                      {!r.reversed && r.withheld > 0 && <span className="small muted" style={{ display: 'block' }}>+ {kes(r.withheld)} tax withheld</span>}
                    </td>
                  </tr>,
                ];
              })}
            </tbody>
            {live.length > 0 && (
              <tfoot>
                <tr>
                  <td colSpan={6}>{live.length === 1 ? 'Received on this payment' : `Received on these ${live.length} payments`}{live.length < sorted.length ? ' (reversed ones left out)' : ''}</td>
                  <td className="num figure">{kes(live.reduce((t, r) => t + r.amount, 0))}</td>
                </tr>
              </tfoot>
            )}
          </table>
        </div>
      ) : error ? null : (
        <CardSkeleton />
      )}
    </section>
  );
}
