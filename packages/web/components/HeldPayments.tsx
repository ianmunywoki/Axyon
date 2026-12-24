'use client';

import Link from 'next/link';
import { useEffect, useId, useRef, useState } from 'react';
import { ErrorNote } from '@/components/ErrorNote';
import { PaymentSheet, sheetInvoiceFrom, usePaystackOn, type SheetInvoice } from '@/components/PaymentSheet';
import { useCompany } from '@/components/Shell';
import { api, ApiError, type ArrivalPlan, type InvoiceDetail, type ToConfirm } from '@/lib/api';
import { ASIDE, inboxLine, providerName, whyItWaits } from '@/lib/inbox';
import { formatDate } from '@/lib/money';
import { kes } from '@/lib/moneyIn';
import { newKey } from '@/lib/requestKey';
import { useApi } from '@/lib/useApi';
import '@/app/inbox.css';

type Item = ToConfirm['items'][number];
type Reason = 'test_payment' | 'provider_says_not_paid';
type Open =
  | { what: 'plan'; item: Item; title: string; confirm: string; body: Record<string, unknown> }
  | { what: 'aside'; attemptId: string; kind: string; reasons: Reason[] }
  | { what: 'sheet'; invoice: SheetInvoice; reference: string };

/**
 * Online payments Axyon couldn't record by itself, on the Invoices page until To confirm has its own
 * place in Money in (G2-07). Every button shows what will happen before anything is saved, in the
 * server's words; amounts, dates and accounts are never the page's to send.
 */
export function HeldPayments({ companyId }: { companyId: string }) {
  const { can } = useCompany();
  const { data, reload } = useApi<ToConfirm>(can('payments:view') ? `/v1/companies/${companyId}/arrivals/to-confirm` : null);
  const paystack = usePaystackOn(companyId, can('payments:create') && can('invoices:view'));
  const [open, setOpen] = useState<Open | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [said, setSaid] = useState('');
  const id = useId();
  if (!data || data.items.length + data.held.length + data.confirmedSince.length === 0) return said ? <p className="sr-only" role="status">{said}</p> : null;
  const base = `/c/${companyId}`;

  const done = (words: string) => {
    setOpen(null);
    setSaid(words);
    reload();
  };
  const byHand = async (h: ToConfirm['held'][number]) => {
    setError(null);
    try {
      const inv = await api<InvoiceDetail>(`/v1/companies/${companyId}/invoices/${h.invoice.id}`);
      if (inv.outstanding <= 0) return setError(`${inv.number} is already paid in full. Record the money against another of ${inv.client}’s invoices, with the reference ${h.reference}.`);
      setOpen({ what: 'sheet', invoice: sheetInvoiceFrom(inv), reference: h.reference.toUpperCase() });
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'The invoice could not be opened.');
    }
  };
  const invoiceLink = (i: { id: string; number: string }) => (can('invoices:view') ? <Link href={`${base}/invoices/${i.id}`} className="mono">{i.number}</Link> : <span className="mono">{i.number}</span>);

  return (
    <section className="card held-payments" aria-labelledby={`${id}-h`}>
      <h2 className="heading" id={`${id}-h`}>Online payments to check</h2>
      <p className="muted" style={{ margin: 0 }}>{inboxLine(data)} Nothing is in the books until you say what it was for.</p>
      <p className="sr-only" role="status">{said}</p>
      <ErrorNote message={error} />
      <ul>
        {data.items.map((p) => {
          const name = `${kes(p.amount)} from ${p.asked?.client ?? 'a client'}`;
          const plan = (title: string, confirm: string, body: Record<string, unknown>) => setOpen({ what: 'plan', item: p, title, confirm, body });
          const aside = p.actions.filter((a): a is Reason => a === 'test_payment' || a === 'provider_says_not_paid');
          return (
            <li key={p.id}>
              <div className="who">
                <span className="figure">{kes(p.amount)}</span>
                <span>{p.asked?.client}</span>
                <span className="small muted">{providerName(p.account.kind)} · {formatDate(p.arrivedOn)}{p.reference && <> · <span className="mono">{p.reference.toUpperCase()}</span></>}{p.asked && <> · {invoiceLink(p.asked.invoice)}</>}</span>
              </div>
              <p className="small muted why">{whyItWaits(p, p.actions)}</p>
              {data.canConfirm && (
                <div className="do">
                  {p.actions.includes('record') && p.asked && (
                    <button className="btn btn-sm" aria-label={`Record ${name} against ${p.asked.invoice.number}`} onClick={() => plan(`Record ${kes(p.amount)}?`, 'Record it', { outcome: 'invoices', invoiceIds: [p.asked!.invoice.id] })}>Record it</button>
                  )}
                  {p.actions.includes('record') && p.asked?.clientId && (
                    <button className="btn btn-sm" aria-label={`Keep ${name} as their credit`} onClick={() => plan(`Keep ${kes(p.amount)} as credit?`, 'Keep as credit', { outcome: 'client_credit' })}>Keep as their credit</button>
                  )}
                  {p.actions.includes('same_payment') && <button className="btn btn-sm" aria-label={`${name} is the same payment`} onClick={() => plan('The same payment?', 'Same payment', { outcome: 'same_payment' })}>Same payment</button>}
                  {!p.actions.includes('same_payment') && p.couldBe[0] && (
                    <button className="btn btn-sm" aria-label={`${name} is the payment of ${formatDate(p.couldBe[0].date)}`} onClick={() => plan('The same payment?', 'Same payment', { outcome: 'same_payment', sameAs: p.couldBe[0]!.arrivalId })}>Same as {p.couldBe[0].receipt?.number ?? formatDate(p.couldBe[0].date)}</button>
                  )}
                  {p.actions.includes('reverse_first') && p.holder?.receipt && <Link className="btn btn-sm" href={`${base}/money-in/${p.holder.receipt.id}`}>Open that payment</Link>}
                  {data.canSetAside && aside.length > 0 && p.attemptId && (
                    <button className="btn btn-sm btn-ghost" aria-label={`Nothing to record for ${name}`} onClick={() => setOpen({ what: 'aside', attemptId: p.attemptId!, kind: p.account.kind, reasons: aside })}>Nothing to record</button>
                  )}
                </div>
              )}
            </li>
          );
        })}
        {data.held.map((h) => (
          <li key={h.attemptId}>
            <div className="who">
              <span className="figure">{h.currency ? `Paid in ${h.currency}` : 'Amount not known'}</span>
              <span>{h.client}</span>
              <span className="small muted">{providerName(h.provider)} · <span className="mono">{h.reference.toUpperCase()}</span> · {invoiceLink(h.invoice)}</span>
            </div>
            <p className="small muted why">
              {h.currency ? `${providerName(h.provider)} took this payment in ${h.currency}. When the shillings reach your bank, record that amount with this reference.` : `${providerName(h.provider)} didn’t say how much arrived. Find it in your ${providerName(h.provider)} account, and record what you see there with this reference.`}
            </p>
            {data.canConfirm && (
              <div className="do">
                {can('invoices:view') && <button className="btn btn-sm" aria-label={`Record what arrived from ${h.client}`} onClick={() => void byHand(h)}>Record what arrived</button>}
                {data.canSetAside && <button className="btn btn-sm btn-ghost" aria-label={`Nothing to record for ${h.client}, ${h.reference}`} onClick={() => setOpen({ what: 'aside', attemptId: h.attemptId, kind: h.provider, reasons: ['provider_says_not_paid', 'test_payment'] })}>Nothing to record</button>}
              </div>
            )}
          </li>
        ))}
        {data.confirmedSince.map((p) => (
          <li key={p.id}>
            <div className="who">
              <span className="figure">{kes(p.amount)}</span>
              <span>{p.asked?.client}</span>
              <span className="small muted">{providerName(p.account.kind)} · {formatDate(p.arrivedOn)}{p.reference && <> · <span className="mono">{p.reference.toUpperCase()}</span></>}</span>
            </div>
            <p className="small muted why">{p.decidedBy ?? 'Someone'} set this aside as never paid, and {providerName(p.account.kind)} has confirmed it since. Axyon holds it for the owner.</p>
          </li>
        ))}
      </ul>
      {data.truncated && <p className="small muted" role="note">Showing the oldest {data.items.length} of {data.count}.</p>}

      {open?.what === 'plan' && <PlanDialog key={open.item.id + open.confirm} companyId={companyId} open={open} onClose={() => setOpen(null)} onDone={done} />}
      {open?.what === 'aside' && <AsideDialog companyId={companyId} open={open} onClose={() => setOpen(null)} onDone={done} />}
      {open?.what === 'sheet' && (
        <PaymentSheet companyId={companyId} invoice={open.invoice} initial={{ noAmount: true, reference: open.reference, channel: 'bank' }} paystack={paystack} onClose={() => setOpen(null)} onRecorded={() => reload()} />
      )}
    </section>
  );
}

/** What will happen, in the server's words, then the one button that does it. */
function PlanDialog({ companyId, open, onClose, onDone }: { companyId: string; open: Extract<Open, { what: 'plan' }>; onClose: () => void; onDone: (words: string) => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const id = useId();
  const path = `/v1/companies/${companyId}/arrivals/${open.item.id}`;
  const [plan, setPlan] = useState<ArrivalPlan | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [checked, setChecked] = useState(false);
  const [busy, setBusy] = useState(false);
  // One key for this decision, kept through retries, so it is made once.
  const [requestKey, setRequestKey] = useState(newKey);
  const from = providerName(open.item.account.kind);

  useEffect(() => {
    const d = ref.current;
    if (d && !d.open) d.showModal();
    let live = true;
    api<ArrivalPlan>(`${path}/plan`, { method: 'POST', body: open.body })
      .then((p) => { if (live) setPlan(p); })
      .catch((err: unknown) => { if (live) setError(err instanceof ApiError ? err.message : 'Axyon couldn’t work this out. Close it and try again.'); });
    return () => { live = false; };
    // Once, when the dialog opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function confirm() {
    if (!plan || busy) return;
    setBusy(true);
    setError(null);
    try {
      await api(`${path}/confirm`, { method: 'POST', body: { ...open.body, stamp: plan.stamp, requestKey, ...(checked ? { checked: true } : {}) } });
      onDone(open.confirm === 'Same payment' ? 'Marked as the same payment.' : `${kes(open.item.amount)} recorded.`);
    } catch (err) {
      if (err instanceof ApiError) {
        const fresh = err.details?.plan as ArrivalPlan | undefined;
        if (fresh) setPlan(fresh);
        if (err.code !== 'OFFLINE') setRequestKey(newKey());
        setError(err.code === 'OFFLINE' ? 'Not saved: Axyon couldn’t be reached. Try again: it won’t be recorded twice.' : err.message);
      } else setError('Not saved. Try again: it won’t be recorded twice.');
      setBusy(false);
    }
  }

  return (
    <dialog className="dialog" ref={ref} onClose={onClose} aria-labelledby={`${id}-t`}>
      <div className="dialog-body">
        <h2 className="heading" id={`${id}-t`}>{open.title}</h2>
        <p className="muted" style={{ margin: 0 }}>{open.item.asked?.client} · {from} · {formatDate(open.item.arrivedOn)}</p>
        <ErrorNote message={error} />
        {plan ? (
          <section className="soft-box" aria-label="What will happen">
            <div className="small" style={{ fontWeight: 600, marginBottom: 4 }}>What will happen</div>
            <ul className="held-plan small" style={{ color: 'var(--ink-soft)' }}>{plan.lines.map((l) => <li key={l}>{l.replace(/KES (?=\d)/g, 'KES\u00a0')}</li>)}</ul>
          </section>
        ) : !error && <p className="small muted">Working it out…</p>}
        {plan?.needsCheck && (
          <label className="row small" style={{ gap: 8, alignItems: 'flex-start' }}>
            <input type="checkbox" checked={checked} onChange={(e) => setChecked(e.target.checked)} style={{ marginTop: 3 }} />
            <span>I found this payment in our {from} account. {from} hasn’t confirmed it to Axyon.</span>
          </label>
        )}
        <div className="row" style={{ justifyContent: 'flex-end' }}>
          <button className="btn" onClick={() => ref.current?.close()}>{plan ? 'Cancel' : 'Close'}</button>
          {plan && <button className="btn btn-primary" disabled={busy || (plan.needsCheck && !checked)} onClick={() => void confirm()}>{busy ? 'Saving…' : open.confirm}</button>}
        </div>
      </div>
    </dialog>
  );
}

/** Nothing to record, and which of the reasons on the list it is. */
function AsideDialog({ companyId, open, onClose, onDone }: { companyId: string; open: Extract<Open, { what: 'aside' }>; onClose: () => void; onDone: (words: string) => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const id = useId();
  const [reason, setReason] = useState<Reason | null>(open.reasons.length === 1 ? open.reasons[0]! : null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (ref.current && !ref.current.open) ref.current.showModal();
  }, []);
  return (
    <dialog className="dialog" ref={ref} onClose={onClose} aria-labelledby={`${id}-t`}>
      <div className="dialog-body">
        <h2 className="heading" id={`${id}-t`}>Nothing to record?</h2>
        <p className="muted" style={{ margin: 0 }}>It leaves this list and nothing goes in the books. It can’t be brought back here yet.</p>
        <ErrorNote message={error} />
        <fieldset className="held-choices">
          <legend className="label" style={{ marginBottom: 6 }}>Why</legend>
          {open.reasons.map((r) => (
            <label key={r}><input type="radio" name={`${id}-why`} checked={reason === r} onChange={() => setReason(r)} /> <span>{ASIDE[r](open.kind)}</span></label>
          ))}
        </fieldset>
        <div className="row" style={{ justifyContent: 'flex-end' }}>
          <button className="btn" onClick={() => ref.current?.close()}>Cancel</button>
          <button
            className="btn btn-primary"
            disabled={busy || !reason}
            onClick={async () => {
              setBusy(true);
              setError(null);
              try {
                await api(`/v1/companies/${companyId}/payments/review/${open.attemptId}/dismiss`, { method: 'POST', body: { reason } });
                onDone('Set aside. Nothing was recorded.');
              } catch (err) {
                setError(err instanceof ApiError ? err.message : 'It could not be closed.');
                setBusy(false);
              }
            }}
          >
            {busy ? 'Saving…' : 'Set it aside'}
          </button>
        </div>
      </div>
    </dialog>
  );
}
