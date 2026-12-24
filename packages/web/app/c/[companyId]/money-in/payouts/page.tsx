'use client';

import { CircleCheck, Clock, Landmark, Lock } from 'lucide-react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { Fragment, useMemo, useState } from 'react';
import { BackLink } from '@/components/Connected';
import { ErrorNote } from '@/components/ErrorNote';
import { DisputeNote } from '@/components/PaystackLine';
import { DecisionSheet, type PayoutAsk } from '@/components/PayoutDecision';
import { PayoutSheet } from '@/components/PayoutSheet';
import { useCompany } from '@/components/Shell';
import { PageSkeleton } from '@/components/Skeleton';
import { SortTh } from '@/components/SortTh';
import { payoutLabel, PAYOUT_PICKS, Payouts } from '@/components/viz/Payouts';
import { PickChip } from '@/components/viz/VizFrame';
import { canOpen } from '@/lib/access';
import type { PayoutCharge, PayoutList, PayoutRow } from '@/lib/api';
import { useLinked } from '@/lib/linked';
import { formatDate } from '@/lib/money';
import { kes } from '@/lib/moneyIn';
import { holdingWords, payoutState, payoutWords } from '@/lib/payouts';
import { type Column, useSort } from '@/lib/sort';
import { useApi } from '@/lib/useApi';
import { plural } from '@/lib/viz/format';
import { usePickFilter } from '@/lib/viz/pick';
import '@/app/payouts.css';

const PAYOUTS: Record<'date' | 'reference' | 'payments' | 'gross' | 'fees' | 'net' | 'state', Column<PayoutRow>> = {
  date: { value: (p) => p.date, first: 'desc' },
  reference: { value: (p) => p.reference },
  payments: { value: (p) => p.payments, first: 'desc' },
  gross: { value: (p) => p.gross, first: 'desc' },
  fees: { value: (p) => p.fees, first: 'desc' },
  net: { value: (p) => p.net, first: 'desc' },
  state: { value: (p) => payoutState(p).rank },
};
const CHARGES: Record<'date' | 'client' | 'amount' | 'fee' | 'out', Column<PayoutCharge & { out: string | null }>> = {
  date: { value: (c) => c.date, first: 'desc' },
  client: { value: (c) => c.client },
  amount: { value: (c) => c.amount, first: 'desc' },
  fee: { value: (c) => c.fee, first: 'desc' },
  out: { value: (c) => c.out ?? '9999', first: 'desc' },
};
const time = (iso: string) => new Date(iso).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Africa/Nairobi' });
/** An amount never breaks after its KES at the end of a line. */
const together = (s: string) => s.replaceAll('KES ', 'KES\u00a0');
const money = (v: number | null) => (v === null ? '–' : kes(v));

/**
 * Paystack payouts (Gate 2, G2-04): what Paystack holds for the company, what it has paid out and kept,
 * and which payments each payout held. Axyon books them by itself; what it can't book says why.
 */
export default function PayoutsPage() {
  const { companyId } = useParams<{ companyId: string }>();
  const { can } = useCompany();
  const allowed = canOpen('payouts', can);
  const base = `/c/${companyId}`;
  const { data: list, error, reload } = useApi<PayoutList>(allowed ? `/v1/companies/${companyId}/payouts` : null);
  const linked = useLinked();
  const [recording, setRecording] = useState(false);
  const [asking, setAsking] = useState<PayoutAsk | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  if (!allowed) {
    return (
      <main className="page page-narrow">
        <h1 className="title">Paystack payouts</h1>
        <div className="soft-box row" style={{ gap: 10 }} role="note"><Lock size={16} aria-hidden className="muted" /><span>Your role doesn’t show money received. The company’s owner can change that.</span></div>
      </main>
    );
  }
  if (error) return <main className="page page-narrow"><ErrorNote message={error} /></main>;
  if (!list) return <PageSkeleton />;
  const h = list.holding;
  const unanswered = list.asked && (!list.asked.answeredAt || list.asked.answeredAt < list.asked.at);
  const heldNet = list.payouts.filter((p) => p.state === 'held' && !p.like && !p.word).reduce((t, p) => t + (p.net ?? 0), 0);
  const used = h.count > 0 || list.payouts.length > 0;

  return (
    <main className="page page-narrow">
      <div className="stack" style={{ gap: 4 }}>
        <BackLink fallback={{ href: `${base}/money-in`, label: 'Sales · Money in' }} />
        <h1 className="title">Paystack payouts</h1>
      </div>
      <p className="lead">
        {together(holdingWords(h, list.asOf))}
        {h.count > 0 && h.net !== null && together(` After its fees that is ${kes(h.net)}.`)}
      </p>

      {(notice || heldNet > 0 || list.disputes.length > 0 || h.late.count > 0 || unanswered) && (
        <div className="po-notes">
          {notice && <div className="alert alert-success" role="status"><CircleCheck size={16} aria-hidden style={{ color: 'var(--success)' }} /><span>{notice}</span></div>}
          {list.disputes.map((d) => <DisputeNote key={d.id} d={d} base={base} />)}
          {h.late.count > 0 && (
            <p className="po-note" role="note"><Clock size={16} aria-hidden style={{ color: 'var(--warning-ink)' }} />
              <span><b>{kes(h.late.amount)} from {plural(h.late.count, 'payment')} has been with Paystack for more than five working days.</b> <span className="po-next">Look for it in your Paystack dashboard, under Payouts.</span></span></p>
          )}
          {heldNet > 0 && h.count > 0 && (
            <p className="po-note" role="note"><Landmark size={16} aria-hidden className="muted" />
              <span>Paystack says it has already paid out {kes(heldNet)}, which isn’t in the books yet. The payments in it are still counted above.</span></p>
          )}
          {unanswered && (
            <p className="po-note" role="note"><Clock size={16} aria-hidden className="muted" />
              <span>Paystack didn’t answer everything when Axyon asked at {time(list.asked!.at)}. Axyon asks again every hour.</span></p>
          )}
        </div>
      )}

      {used ? (
        <>
          <Payouts list={list} linked={linked} />
          <Tables list={list} linked={linked} base={base} onRecord={list.canRecord && h.count > 0 ? () => { setNotice(null); setRecording(true); } : null} onAsk={(x) => { setNotice(null); setAsking(x); }} />
        </>
      ) : (
        <div className="card empty">
          <Landmark size={24} aria-hidden className="muted" />
          <p className="heading">No payments through Paystack yet</p>
          <p className="muted">When a client pays online, Paystack holds the money for about two working days and then pays it out to you, less its fees. Each payout shows here, with the payments it held.</p>
          <Link className="btn" href={`${base}/settings/payments`}>Online payments</Link>
        </div>
      )}

      {recording && (
        <PayoutSheet companyId={companyId} list={list} onClose={() => setRecording(false)}
          onRecorded={(net) => { setRecording(false); setNotice(`Sent for approval: ${kes(net)} from Paystack. It goes into the books once someone approves it.`); reload(); }} />
      )}
      {asking && <DecisionSheet companyId={companyId} list={list} ask={asking} onClose={() => setAsking(null)} onDone={(said) => { setAsking(null); setNotice(said); reload(); }} />}
    </main>
  );
}

function Tables({ list, linked, base, onRecord, onAsk }: { list: PayoutList; linked: ReturnType<typeof useLinked>; base: string; onRecord: (() => void) | null; onAsk: (ask: PayoutAsk) => void }) {
  const { hover, setHover, setPick } = linked;
  const dates = useMemo(() => new Map(list.payouts.map((p) => [p.id, p.date])), [list.payouts]);
  const all = useMemo(() => [...list.holding.items, ...list.charges].map((c) => ({ ...c, out: c.payoutId ? dates.get(c.payoutId) ?? null : null })), [list, dates]);
  const rowOf = (id: string) => list.payouts.find((p) => p.id === id);
  const picked = usePickFilter(linked, {
    kinds: PAYOUT_PICKS,
    rows: all,
    matches: (p, c) => (p.kind === 'payout' ? c.payoutId === p.id : c.id === p.id),
    label: (p) => { const r = rowOf(p.id); return p.kind === 'payout' ? (r ? payoutLabel(r) : null) : all.find((c) => c.id === p.id)?.client ?? null; },
  });
  const payouts = useSort('payouts', list.payouts, PAYOUTS, { key: 'date', dir: 'desc' });
  const charges = useSort('payout-charges', picked.rows ?? [], CHARGES, { key: 'date', dir: 'desc' });
  const gross = charges.sorted.reduce((t, c) => t + c.amount, 0);
  const fees = charges.sorted.reduce((t, c) => t + (c.fee ?? 0), 0);
  const opens = (p: PayoutRow) => p.payments > 0 && !p.holds && p.state !== 'declined';
  const show = (p: PayoutRow) => { if (opens(p)) setPick({ kind: 'payout', id: p.id, label: payoutLabel(p) }); };

  return (
    <>
      <section className="stack" style={{ gap: 12 }} aria-labelledby="po-h">
        <div className="row-between">
          <h2 className="heading" id="po-h">Paid out to you</h2>
          {onRecord && <button className="btn" onClick={onRecord}><Landmark size={16} aria-hidden /> Record a payout</button>}
        </div>
        {list.truncated && <p className="small muted" role="note">Showing the newest {list.payouts.length} payouts.</p>}
        {list.payouts.length === 0 ? <p className="muted">Nothing has been paid out yet.</p> : (
          <div className="table-wrap">
            <table className="table po-table">
              <thead><tr>
                <SortTh k="date" sort={payouts.sort} onSort={payouts.toggle}>Paid out</SortTh>
                <SortTh k="reference" sort={payouts.sort} onSort={payouts.toggle}>Paystack’s number</SortTh>
                <SortTh k="payments" sort={payouts.sort} onSort={payouts.toggle} num>Payments</SortTh>
                <SortTh k="gross" sort={payouts.sort} onSort={payouts.toggle} num>Clients paid</SortTh>
                <SortTh k="fees" sort={payouts.sort} onSort={payouts.toggle} num>Paystack kept</SortTh>
                <SortTh k="net" sort={payouts.sort} onSort={payouts.toggle} num>You received</SortTh>
                <SortTh k="state" sort={payouts.sort} onSort={payouts.toggle}>State</SortTh>
              </tr></thead>
              <tbody>
                {payouts.sorted.map((p) => {
                  const s = payoutState(p);
                  const w = payoutWords(p, list);
                  return (
                    <Fragment key={p.id}>
                      <tr className={opens(p) ? 'link' : undefined} data-hot={hover === p.id || undefined} onClick={() => show(p)}
                        onPointerEnter={(e) => { if (e.pointerType !== 'touch') setHover(p.id); }} onPointerLeave={() => setHover(null)}>
                        <td>{opens(p) ? <button type="button" className="po-open" aria-label={`Show the ${plural(p.payments, 'payment')} in the payout of ${formatDate(p.date)}`} onClick={(e) => { e.stopPropagation(); show(p); }}>{formatDate(p.date)}</button> : formatDate(p.date)}
                          {p.entryDate && p.entryDate !== p.date && <span className="small muted" style={{ display: 'block' }}>in the books {formatDate(p.entryDate)}</span>}</td>
                        <td className="mono">{p.reference ?? '–'}{p.byHand && <span className="small muted" style={{ display: 'block', fontFamily: 'var(--font-sans)' }}>recorded by {p.byHand}{p.soleSigner ? ', who approved it alone' : p.approvedBy ? `, approved by ${p.approvedBy}` : ''}</span>}</td>
                        <td className="num">{p.payments || '–'}</td>
                        <td className="num figure">{money(p.gross)}</td>
                        <td className="num figure">{money(p.fees)}{!!p.deductions && <span className="small" style={{ display: 'block' }}>and took off {kes(p.deductions)}</span>}</td>
                        <td className="num"><span className="figure">{money(p.net)}</span>{p.account && <span className="small muted" style={{ display: 'block' }}>into {p.account}</span>}</td>
                        <td><span className={`chip${s.tone === 'neutral' ? '' : ` tone-${s.tone}`}`}><span className="dot" aria-hidden />{s.label}</span></td>
                      </tr>
                      {w && (
                        <tr className="po-why"><td colSpan={7} className="small"><div>
                          <span><b>{w.what}</b> {w.next}</span>
                          {(p.canApprove || p.canTakeBack || p.canSaySame || p.canClose || p.canSayLookedInto) && (
                            <span className="po-acts">
                              {p.canApprove && <button type="button" className="btn btn-sm btn-primary" onClick={() => onAsk({ kind: 'approve', payout: p })}>Check and approve</button>}
                              {p.canTakeBack && <button type="button" className="btn btn-sm" onClick={() => onAsk({ kind: 'take_back', payout: p })}>Take it back</button>}
                              {p.canSaySame && <button type="button" className="btn btn-sm" onClick={() => onAsk({ kind: 'same', payout: p })}>It’s the same payout</button>}
                              {p.canClose && <button type="button" className="btn btn-sm" onClick={() => onAsk({ kind: 'closed', payout: p })}>Close it</button>}
                              {p.canSayLookedInto && p.late && <button type="button" className="btn btn-sm" onClick={() => onAsk({ kind: 'looked_into', payout: p })}>I’ve looked into it</button>}
                            </span>
                          )}
                        </div></td></tr>
                      )}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="stack" style={{ gap: 12 }} aria-labelledby="pc-h">
        <div className="viz-tools">
          <h2 className="heading" id="pc-h">Payments through Paystack</h2>
          <PickChip pick={picked.pick} label={picked.chipLabel} onClear={() => setPick(null)} />
        </div>
        {charges.sorted.length === 0 ? <p className="muted">No payments here.</p> : (
          <div className="table-wrap">
            <table className="table po-table">
              <thead><tr>
                <SortTh k="date" sort={charges.sort} onSort={charges.toggle}>Client paid</SortTh>
                <SortTh k="client" sort={charges.sort} onSort={charges.toggle}>Client</SortTh>
                <SortTh k="out" sort={charges.sort} onSort={charges.toggle}>Paid out</SortTh>
                <SortTh k="fee" sort={charges.sort} onSort={charges.toggle} num>Paystack’s fee</SortTh>
                <SortTh k="amount" sort={charges.sort} onSort={charges.toggle} num>Amount</SortTh>
              </tr></thead>
              <tbody>
                {charges.sorted.map((c) => (
                  <tr key={c.id} data-hot={hover === c.id || (!!hover && hover === c.payoutId) || undefined} onPointerEnter={(e) => { if (e.pointerType !== 'touch') setHover(c.id); }} onPointerLeave={() => setHover(null)}>
                    <td>{formatDate(c.date)}</td>
                    <td>{c.receiptId ? <Link href={`${base}/money-in/${c.receiptId}`}>{c.client ?? 'Payment'}</Link> : c.client ?? 'Payment'}{c.invoice && <span className="code" style={{ display: 'block' }}>{c.invoice}</span>}</td>
                    <td>{c.out ? formatDate(c.out) : <span className="muted">With Paystack</span>}</td>
                    <td className="num figure">{c.fee === null ? <span className="muted">not known yet</span> : kes(c.fee)}</td>
                    <td className="num figure">{kes(c.amount)}</td>
                  </tr>
                ))}
              </tbody>
              <tfoot><tr><td colSpan={3}>{charges.sorted.length === 1 ? 'This payment' : `These ${charges.sorted.length} payments`}</td><td className="num figure">{kes(fees)}</td><td className="num figure">{kes(gross)}</td></tr></tfoot>
            </table>
          </div>
        )}
      </section>
    </>
  );
}
