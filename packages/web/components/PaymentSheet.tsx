'use client';

import { CircleCheck, Wallet } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { api, ApiError, signInRedirect, type Channel, type InvoiceDetail, type RecordedPayment } from '@/lib/api';
import { useApi } from '@/lib/useApi';
import { CHANNEL_SHORT, MATCH, REFERENCE_LABEL } from '@/lib/labels';
import { formatDate, parseMoney, todayIso } from '@/lib/money';
import { kes, matchFor, reasonFor, whatWillHappen } from '@/lib/moneyIn';
import { newKey } from '@/lib/requestKey';

/** What the sheet needs to know about the invoice: from the invoice page or from the unpaid list. */
export interface SheetInvoice {
  id: string;
  number: string;
  client: string;
  issueDate: string;
  net: number;
  vat: number;
  gross: number;
  outstanding: number;
  /** What Axyon expects to arrive, after the client's withholding. */
  expected?: number | null;
  /** How this client paid last. */
  lastChannel?: Channel | null;
}

const ORDER: Channel[] = ['mpesa', 'bank', 'wise', 'paystack'];
const REFERENCE = /^[A-Z0-9][A-Z0-9 ./_#:-]{2,99}$/;
const typed = (minor: number) => `${Math.floor(minor / 100).toLocaleString('en-KE')}${minor % 100 ? `.${String(minor % 100).padStart(2, '0')}` : ''}`;
/** Whether any field has something wrong with it. A field that was corrected stays as a key with nothing in it. */
export const anyProblem = (fields: Record<string, string | undefined>) => Object.values(fields).some(Boolean);

/** What the person answered when asked whether this is another payment, or one transfer for two invoices. */
interface Said { sameTransfer?: boolean; sameReference?: boolean; anotherPayment?: boolean }
interface Problem { message: string; code?: string; details?: Record<string, unknown> }

/**
 * Record a payment: the one sheet, wherever a payment is recorded by hand (H-021, section 4). It
 * fills in what Axyon expects to arrive, says what will happen before anything is saved, and sends
 * a one-time key with each submission, so a double press or a retry records the payment once.
 */
export function PaymentSheet({ companyId, invoice, initial, paystack, onClose, onRecorded }: {
  companyId: string;
  invoice: SheetInvoice;
  initial?: { amount?: number; reference?: string; channel?: Channel; /** Empty: the person says what reached the account. */ noAmount?: boolean };
  /** Offer Paystack as a way it was paid: only while Paystack is connected and switched on. */
  paystack: boolean;
  onClose: () => void;
  onRecorded: (r: RecordedPayment) => void;
}) {
  const router = useRouter();
  const ref = useRef<HTMLDialogElement>(null);
  const refField = useRef<HTMLInputElement>(null);
  const said = useRef<Said>({});
  const id = useId();
  const channels = ORDER.filter((c) => c !== 'paystack' || paystack);
  const first = initial?.amount ?? invoice.expected ?? invoice.outstanding;
  const startChannel = [initial?.channel, invoice.lastChannel].find((c): c is Channel => !!c && channels.includes(c)) ?? 'mpesa';
  const [amount, setAmount] = useState(first > 0 && !initial?.noAmount ? typed(first) : '');
  const [channel, setChannel] = useState<Channel>(startChannel);
  const [date, setDate] = useState(todayIso());
  const [reference, setReference] = useState(initial?.reference ?? '');
  // One key per submission of this sheet, kept through retries, so the same payment is never recorded twice.
  const [requestKey, setRequestKey] = useState(newKey);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [fields, setFields] = useState<{ amount?: string; date?: string; reference?: string }>({});
  // More than is owed: what is beyond is kept as the client's credit, when the person says so.
  const [keep, setKeep] = useState(false);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<RecordedPayment | null>(null);
  const today = todayIso();

  useEffect(() => {
    const d = ref.current;
    if (d && !d.open) d.showModal();
    // With the amount filled in, the reference is what is left to type.
    if (first > 0) refField.current?.focus();
    // Once, when the sheet opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const cents = parseMoney(amount);
  const preview = useMemo(() => (cents === null ? null : whatWillHappen(cents, invoice, channel)), [cents, invoice, channel]);
  const over = preview?.kind === 'overpayment';
  const filledIn = invoice.expected && cents === invoice.expected && initial?.amount === undefined
    ? `Filled in for you: ${reasonFor(matchFor(invoice.expected, invoice).kind, invoice)}.`
    : null;

  function check() {
    const f: typeof fields = {};
    if (cents === null) f.amount = 'Enter the amount received, for example 111,000.';
    else if (over && !keep) f.amount = `${preview!.lines[0]} Check it, or keep the rest as ${invoice.client}’s credit.`;
    if (date > today) f.date = 'A payment can’t be dated in the future.';
    else if (date < invoice.issueDate) f.date = `A payment can’t be dated before the invoice (${formatDate(invoice.issueDate)}).`;
    const r = reference.trim().toUpperCase().replace(/\s+/g, ' ');
    if (!r) f.reference = `Enter the ${REFERENCE_LABEL[channel].toLowerCase()}. It is what stops one payment being counted twice.`;
    else if (!REFERENCE.test(r)) f.reference = 'Use 3 to 100 letters and digits (spaces and . / - _ # : are fine).';
    setFields(f);
    return !anyProblem(f);
  }

  async function submit(more: Said = {}) {
    if (busy || !check() || cents === null) return;
    // One answer can lead to another question: what was said to the first still stands. Sending the form afresh asks again.
    const opts = Object.keys(more).length ? { ...said.current, ...more } : {};
    said.current = opts;
    setBusy(true);
    setProblem(null);
    try {
      const r = await api<RecordedPayment>(`/v1/companies/${companyId}/invoices/${invoice.id}/receipts`, {
        method: 'POST',
        body: { date, channel, amount: cents, reference: reference.trim(), requestKey, ...opts, ...(over && keep ? { rest: 'client_credit' } : {}) },
      });
      setDone(r);
      setRequestKey(newKey());
      onRecorded(r);
    } catch (err) {
      const to = signInRedirect(err);
      if (to) return router.replace(to);
      if (err instanceof ApiError) {
        // Not saved for certain only when the server answered. Without an answer it may have been:
        // the same key sent again is then recorded once at most.
        if (err.code === 'OFFLINE') setProblem({ message: 'Not saved: Axyon couldn’t be reached. Try again: the same payment won’t be recorded twice.', code: err.code });
        else {
          if (err.code === 'REQUEST_KEY_USED') setRequestKey(newKey());
          setProblem({ message: err.message, code: err.code, details: err.details });
        }
      } else setProblem({ message: 'Not saved. Try again: the same payment won’t be recorded twice.' });
    } finally {
      setBusy(false);
    }
  }

  const close = () => ref.current?.close();
  const dup = problem?.code === 'DUPLICATE_PAYMENT' ? problem.details as { receiptId?: string; sameInvoice?: boolean; otherMethod?: boolean } | undefined : undefined;
  // Said only after an attempt that was stopped here: correcting a field clears it, and typing alone never shows it.
  const refused = anyProblem(fields);
  // The same reference in another bank account, or the same money on a statement: a question, not a refusal.
  const twin = problem?.code === 'SAME_REFERENCE' || problem?.code === 'ON_STATEMENT' ? problem.details as { receiptId?: string | null } | undefined ?? {} : undefined;
  const owed = problem?.code === 'OVERPAYMENT' ? Number(problem.details?.owed) : null;

  return (
    <dialog className="dialog sheet" ref={ref} onClose={onClose} aria-labelledby={`${id}-t`}>
      {done ? (
        <div className="dialog-body" role="status">
          <div className="row" style={{ gap: 10 }}>
            <CircleCheck size={22} aria-hidden style={{ color: 'var(--success)' }} />
            <h2 className="heading" id={`${id}-t`}>{kes(cents ?? 0)} recorded</h2>
          </div>
          <p style={{ color: 'var(--ink-soft)' }}>
            {MATCH[done.match] ?? ''} {done.number ? <>Receipt <span className="mono">{done.number}</span>.</> : null}
            {done.replayed ? ' It had already been recorded: nothing was recorded twice.' : ''}
          </p>
          {done.withheldIncomeTax + done.withheldVat > 0 && (
            <p className="small muted">Ask {invoice.client} for the withholding certificate: the {kes(done.withheldIncomeTax + done.withheldVat)} they kept is your tax credit once it comes.</p>
          )}
          <div className="row sheet-actions" style={{ justifyContent: 'flex-end' }}>
            <Link className="btn" href={`/c/${companyId}/money-in/${done.receiptId}`}>View receipt</Link>
            <button className="btn btn-primary" onClick={close} autoFocus>Done</button>
          </div>
        </div>
      ) : (
        <form className="dialog-body" noValidate onSubmit={(e) => { e.preventDefault(); void submit(); }}>
          <div className="stack" style={{ gap: 2 }}>
            <h2 className="heading" id={`${id}-t`}>Record a payment</h2>
            <p className="muted">{invoice.client} · <span className="mono">{invoice.number}</span></p>
            <p className="small muted">Still owed <span className="figure" style={{ color: 'var(--ink)' }}>{kes(invoice.outstanding)}</span></p>
          </div>

          {(problem || refused) && (
            <div className={`alert ${twin ? 'alert-warning' : 'alert-critical'}`} role="alert" style={{ display: 'grid', gap: 8, color: 'var(--ink)' }}>
              <span style={{ color: twin ? 'var(--ink)' : 'var(--critical)' }}>{problem?.message ?? 'Nothing was recorded. Check the fields marked below.'}</span>
              {(dup || twin || owed || problem?.code === 'PERIOD_LOCKED' || problem?.code === 'ALREADY_PAID') && (
                <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
                  {dup?.receiptId && <Link className="btn btn-sm" href={`/c/${companyId}/money-in/${dup.receiptId}`}>Open that payment</Link>}
                  {dup && !dup.sameInvoice && !dup.otherMethod && <button type="button" className="btn btn-sm" onClick={() => void submit({ sameTransfer: true })}>It also pays {invoice.number}</button>}
                  {twin?.receiptId && <Link className="btn btn-sm" href={`/c/${companyId}/money-in/${twin.receiptId}`}>Open that payment</Link>}
                  {twin && <button type="button" className="btn btn-sm" disabled={busy} onClick={() => void submit(problem?.code === 'ON_STATEMENT' ? { anotherPayment: true } : { sameReference: true })}>It’s a different payment</button>}
                  {owed ? <button type="button" className="btn btn-sm" onClick={() => { setAmount(typed(owed)); setProblem(null); }}>Record {kes(owed)}</button> : null}
                  {problem?.code === 'PERIOD_LOCKED' && <button type="button" className="btn btn-sm" onClick={() => { setDate(today); setProblem(null); }}>Use today’s date</button>}
                  {problem?.code === 'ALREADY_PAID' && <Link className="btn btn-sm" href={`/c/${companyId}/invoices/${invoice.id}`}>Open the invoice</Link>}
                </div>
              )}
            </div>
          )}

          <div className="field">
            <label htmlFor={`${id}-amount`}>Amount received</label>
            <div className="input-prefix">
              <span aria-hidden>KES</span>
              <input id={`${id}-amount`} className="input mono num" inputMode="decimal" autoComplete="off" value={amount} aria-invalid={!!fields.amount}
                aria-describedby={`${id}-amount-hint`} onChange={(e) => { setAmount(e.target.value); setFields((f) => ({ ...f, amount: undefined })); }} />
            </div>
            <span className="hint" id={`${id}-amount-hint`}>{fields.amount ? <span style={{ color: 'var(--critical)' }}>{fields.amount}</span> : filledIn ?? 'What actually arrived. Axyon recognises the 5% and 2% the client may keep back.'}</span>
          </div>

          <fieldset className="field choices">
            <legend className="label">Paid by</legend>
            <div className="choice-row">
              {channels.map((c) => (
                <label key={c} className="choice">
                  <input type="radio" name={`${id}-channel`} value={c} checked={channel === c} onChange={() => setChannel(c)} />
                  <span>{CHANNEL_SHORT[c]}</span>
                </label>
              ))}
            </div>
          </fieldset>

          <div className="grid-2 sheet-grid">
            <div className="field">
              <label htmlFor={`${id}-date`}>Date received</label>
              <input id={`${id}-date`} type="date" className="input" value={date} min={invoice.issueDate} max={today} aria-invalid={!!fields.date}
                aria-describedby={fields.date ? `${id}-date-err` : undefined} onChange={(e) => { setDate(e.target.value); setFields((f) => ({ ...f, date: undefined })); }} />
              {fields.date && <span className="hint" id={`${id}-date-err`} style={{ color: 'var(--critical)' }}>{fields.date}</span>}
            </div>
            <div className="field">
              <label htmlFor={`${id}-ref`}>{REFERENCE_LABEL[channel]}</label>
              <input ref={refField} id={`${id}-ref`} className="input mono" value={reference} maxLength={100} autoComplete="off" spellCheck={false} required aria-invalid={!!fields.reference}
                aria-describedby={fields.reference ? `${id}-ref-err` : undefined} placeholder={channel === 'mpesa' ? 'SKL1234XYZ' : ''}
                onChange={(e) => { setReference(e.target.value.toUpperCase()); setFields((f) => ({ ...f, reference: undefined })); }} />
              {fields.reference && <span className="hint" id={`${id}-ref-err`} style={{ color: 'var(--critical)' }}>{fields.reference}</span>}
            </div>
          </div>

          {over && cents !== null && (
            <label className="row small" style={{ gap: 8, alignItems: 'flex-start' }}>
              <input type="checkbox" checked={keep} onChange={(e) => { setKeep(e.target.checked); setFields((f) => ({ ...f, amount: undefined })); }} style={{ marginTop: 3 }} />
              <span>{kes(cents - invoice.outstanding)} is more than is owed. Keep it as {invoice.client}’s credit.</span>
            </label>
          )}
          {over && keep && cents !== null && (
            <section className="soft-box" aria-label="What will happen">
              <div className="small" style={{ fontWeight: 600, marginBottom: 4 }}>What will happen</div>
              <div className="small" style={{ color: 'var(--ink-soft)' }}>{invoice.number} is paid in full with {kes(invoice.outstanding)}.</div>
              <div className="small" style={{ color: 'var(--ink-soft)' }}>{kes(cents - invoice.outstanding)} is kept as {invoice.client}’s credit.</div>
            </section>
          )}

          {preview?.ok && (
            <section className="soft-box" aria-label="What will happen">
              <div className="small" style={{ fontWeight: 600, marginBottom: 4 }}>What will happen</div>
              {preview.lines.map((l) => <div key={l} className="small" style={{ color: 'var(--ink-soft)' }}>{l}</div>)}
            </section>
          )}

          <div className="row sheet-actions" style={{ justifyContent: 'flex-end' }}>
            <button type="button" className="btn" onClick={close}>Cancel</button>
            <button className="btn btn-primary" disabled={busy}>
              <Wallet size={16} aria-hidden /> {busy ? 'Recording…' : cents ? `Record ${kes(cents)}` : 'Record'}
            </button>
          </div>
        </form>
      )}
    </dialog>
  );
}

/** The sheet's view of an invoice opened on its own page. */
export function sheetInvoiceFrom(inv: InvoiceDetail): SheetInvoice {
  const untouched = inv.outstanding === inv.gross && inv.credited === 0;
  const live = (inv.receipts ?? []).filter((r) => !r.reversed);
  return {
    id: inv.id,
    number: inv.number,
    client: inv.client,
    issueDate: inv.issueDate,
    net: inv.net,
    vat: inv.vat,
    gross: inv.gross,
    outstanding: inv.outstanding,
    expected: untouched && inv.expected ? inv.expected.receive : inv.outstanding,
    lastChannel: live.map((r) => r.channel).filter((c): c is Channel => c !== 'credit').at(-1) ?? null,
  };
}

/** Whether Paystack is connected and switched on here, so the sheet may offer it as a way paid. */
export function usePaystackOn(companyId: string, wanted: boolean): boolean {
  const { data } = useApi<{ available: boolean; paystack: { enabled: boolean } }>(wanted ? `/v1/companies/${companyId}/settings/payments` : null);
  return !!data?.available && !!data.paystack.enabled;
}
