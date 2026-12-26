'use client';

import { useEffect, useId, useRef, useState } from 'react';
import { ErrorNote } from '@/components/ErrorNote';
import { api, ApiError, type ClientCredit, type CreditUsePlan, type Refund } from '@/lib/api';
import { REFUND_STEPS, type RefundStep } from '@/lib/credits';
import { formatDate, parseMoney, todayIso } from '@/lib/money';
import { kes } from '@/lib/moneyIn';
import { newKey } from '@/lib/requestKey';
import '@/app/inbox.css';

// The dialogs that use a client's credit, and refund it. Each says what will happen before anything is
// saved, and sends one key with each decision, so a retry never does it twice.

const OFFLINE = 'Not saved: Axyon couldn’t be reached. Try again: it won’t be done twice.';
const said = (err: unknown) => (err instanceof ApiError ? (err.code === 'OFFLINE' ? OFFLINE : err.message) : 'Not saved. Try again: it won’t be done twice.');

function Frame({ title, about, lines, error, onClose, onSubmit, button, busy, ready = true, danger, children }: {
  title: string; about?: string; lines?: readonly string[]; error: string | null; onClose: () => void; onSubmit: () => void; button: string; busy: boolean; ready?: boolean; danger?: boolean; children?: React.ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const id = useId();
  useEffect(() => {
    if (ref.current && !ref.current.open) ref.current.showModal();
  }, []);
  return (
    <dialog className="dialog" ref={ref} onClose={onClose} aria-labelledby={`${id}-t`}>
      <form className="dialog-body" onSubmit={(e) => { e.preventDefault(); if (!busy && ready) onSubmit(); }}>
        <h2 className="heading" id={`${id}-t`}>{title}</h2>
        {about && <p className="muted" style={{ margin: 0 }}>{about}</p>}
        <ErrorNote message={error} />
        {children}
        {lines && lines.length > 0 && (
          <section className="soft-box" aria-label="What will happen">
            <div className="small" style={{ fontWeight: 600, marginBottom: 4 }}>What will happen</div>
            <ul className="held-plan small" style={{ color: 'var(--ink-soft)' }}>{lines.map((l) => <li key={l}>{l.replace(/KES (?=\d)/g, 'KES\u00a0')}</li>)}</ul>
          </section>
        )}
        <div className="row" style={{ justifyContent: 'flex-end' }}>
          <button type="button" className="btn" onClick={() => ref.current?.close()}>Cancel</button>
          <button className={`btn ${danger ? 'btn-danger' : 'btn-primary'}`} disabled={busy || !ready}>{busy ? 'Saving…' : button}</button>
        </div>
      </form>
    </dialog>
  );
}

function Field({ label, hint, children }: { label: string; hint?: string; children: (id: string) => React.ReactNode }) {
  const id = useId();
  return <div className="field"><label htmlFor={id}>{label}</label>{children(id)}{hint && <span className="hint">{hint}</span>}</div>;
}

/** Use a client's credit on their invoice: how much, and what that does, from the server. */
export function UseCreditDialog({ companyId, invoice, available, onClose, onDone }: { companyId: string; invoice: { id: string; number: string; client: string; outstanding: number }; available: number; onClose: () => void; onDone: (words: string) => void }) {
  const path = `/v1/companies/${companyId}/invoices/${invoice.id}/credit`;
  const [typed, setTyped] = useState((Math.min(available, invoice.outstanding) / 100).toFixed(2).replace(/\.00$/, ''));
  const [plan, setPlan] = useState<CreditUsePlan | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [requestKey, setRequestKey] = useState(newKey);
  const amount = parseMoney(typed);

  // What it does, a moment after the last key pressed.
  useEffect(() => {
    let live = true;
    const wait = setTimeout(() => {
      if (!amount) return;
      api<CreditUsePlan>(`${path}/plan`, { method: 'POST', body: { amount } })
        .then((p) => { if (live) { setPlan(p); setError(null); } })
        .catch((err: unknown) => { if (live) { setPlan(null); setError(said(err)); } });
    }, 250);
    return () => { live = false; clearTimeout(wait); };
  }, [path, amount]);
  const shown = plan && plan.amount === amount ? plan : null;

  async function submit() {
    if (!shown) return;
    setBusy(true);
    setError(null);
    try {
      await api(path, { method: 'POST', body: { amount: shown.amount, stamp: shown.stamp, requestKey } });
      onDone(`${kes(shown.amount)} of ${invoice.client}’s credit used on ${invoice.number}.`);
    } catch (err) {
      const fresh = err instanceof ApiError ? (err.details?.plan as CreditUsePlan | undefined) : undefined;
      if (fresh) setPlan(fresh);
      if (!(err instanceof ApiError && err.code === 'OFFLINE')) setRequestKey(newKey());
      setError(said(err));
      setBusy(false);
    }
  }
  return (
    <Frame title="Use their credit" about={`${invoice.client} has ${kes(available)} in credit. ${invoice.number} owes ${kes(invoice.outstanding)}.`} lines={shown?.lines} error={error} onClose={onClose} onSubmit={() => void submit()} button={shown ? `Use ${kes(shown.amount)}` : 'Use it'} busy={busy} ready={!!shown}>
      <Field label="Amount (KES)">{(id) => <input id={id} className="input mono num" inputMode="decimal" autoComplete="off" value={typed} onChange={(e) => setTyped(e.target.value)} aria-invalid={!amount} />}</Field>
    </Frame>
  );
}

/** Take back credit used on an invoice. */
export function TakeBackDialog({ companyId, use, onClose, onDone }: { companyId: string; use: { receiptId: string; amount: number; invoice: string; date: string }; onClose: () => void; onDone: (words: string) => void }) {
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  async function submit() {
    if (reason.trim().length < 3) return setError('Say why, for example “used on the wrong invoice”.');
    setBusy(true);
    setError(null);
    try {
      await api(`/v1/companies/${companyId}/credit-uses/${use.receiptId}/take-back`, { method: 'POST', body: { reason: reason.trim() } });
      onDone(`Taken back. ${use.invoice} owes ${kes(use.amount)} again, and the client has it as credit.`);
    } catch (err) {
      setError(said(err));
      setBusy(false);
    }
  }
  return (
    <Frame title={`Take ${kes(use.amount)} back?`} lines={[`${use.invoice} owes ${kes(use.amount)} again, and the client has it as credit.`, `Your books keep both, dated ${formatDate(use.date)}, the day it was used. Nothing is deleted.`]} error={error} onClose={onClose} onSubmit={() => void submit()} button="Take it back" busy={busy} danger>
      <Field label="Why">{(id) => <input id={id} className="input" value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} />}</Field>
    </Frame>
  );
}

/** Ask for a client's credit to be paid back. */
export function AskRefundDialog({ companyId, credit, accounts, client, onClose, onDone }: { companyId: string; credit: ClientCredit['credits'][number]; accounts: ClientCredit['accounts']; client: string; onClose: () => void; onDone: (words: string) => void }) {
  const [typed, setTyped] = useState((credit.left / 100).toFixed(2).replace(/\.00$/, ''));
  const [account, setAccount] = useState(accounts.length === 1 ? accounts[0]!.id : '');
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [requestKey, setRequestKey] = useState(newKey);
  const amount = parseMoney(typed);
  async function submit() {
    if (!amount) return setError('Enter the amount to pay back.');
    if (!account) return setError('Choose the account it is paid from.');
    if (reason.trim().length < 3) return setError('Say why the client gets this back, for example “paid the same invoice twice”.');
    setBusy(true);
    setError(null);
    try {
      await api(`/v1/companies/${companyId}/refunds`, { method: 'POST', body: { creditId: credit.id, amount, accountId: account, reason: reason.trim(), requestKey } });
      onDone(`Asked. ${kes(amount)} is set aside for ${client} until somebody approves it.`);
    } catch (err) {
      if (!(err instanceof ApiError && err.code === 'OFFLINE')) setRequestKey(newKey());
      setError(said(err));
      setBusy(false);
    }
  }
  return (
    <Frame title={`Pay ${client} back`} about={`${kes(credit.left)} is left of the ${kes(credit.amount)} that came on ${formatDate(credit.date)}.`} error={error} onClose={onClose} onSubmit={() => void submit()} button="Ask for approval" busy={busy}
      lines={['The money is set aside, so nobody uses it for an invoice meanwhile.', 'Somebody else approves it. Then you pay the client from your bank or phone, and record it here. Axyon doesn’t send the money.']}>
      <Field label="Amount (KES)">{(id) => <input id={id} className="input mono num" inputMode="decimal" autoComplete="off" value={typed} onChange={(e) => setTyped(e.target.value)} aria-invalid={!amount} />}</Field>
      <Field label="Paid from">{(id) => (
        <select id={id} className="input" value={account} onChange={(e) => setAccount(e.target.value)}>
          <option value="">Choose…</option>
          {accounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
        </select>
      )}</Field>
      <Field label="Why" hint="Whoever approves it reads this.">{(id) => <input id={id} className="input" value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} />}</Field>
    </Frame>
  );
}

const PATH: Record<RefundStep, string> = { approve: 'approval', decline: 'approval', withdraw: 'withdraw', paid: 'paid', takeBack: 'take-back' };

/** One step of a refund: approve, decline, withdraw, say it is paid, or take it back. */
export function RefundDialog({ companyId, refund: r, step, onClose, onDone }: { companyId: string; refund: Refund; step: RefundStep; onClose: () => void; onDone: (words: string) => void }) {
  const s = REFUND_STEPS[step](r);
  const [words, setWords] = useState('');
  const today = todayIso();
  const [paidOn, setPaidOn] = useState(today);
  const [reference, setReference] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const mustSay = step === 'decline' || step === 'takeBack' || (step === 'approve' && r.can.alone);
  async function submit() {
    if (mustSay && words.trim().length < 3) return setError('Say why, in a few words.');
    if (step === 'paid' && reference.trim().length < 3) return setError('Enter the bank’s or M-Pesa’s reference for the money you sent.');
    setBusy(true);
    setError(null);
    const body = step === 'paid' ? { paidOn, reference } : step === 'takeBack' ? { reason: words.trim() } : { ...(words.trim() ? { note: words.trim() } : {}), ...(step === 'approve' || step === 'decline' ? { decision: step } : {}) };
    try {
      await api(`/v1/companies/${companyId}/refunds/${r.id}/${PATH[step]}`, { method: 'POST', body });
      onDone({ approve: `Approved. ${kes(r.amount)} can be paid to ${r.client.name}.`, decline: 'Declined. The client keeps the credit.', withdraw: 'Withdrawn. The client keeps the credit.', paid: `${kes(r.amount)} paid back to ${r.client.name}, and recorded.`, takeBack: 'Undone. The client has the credit again.' }[step]);
    } catch (err) {
      setError(said(err));
      setBusy(false);
    }
  }
  return (
    <Frame title={s.title} lines={s.lines} error={error} onClose={onClose} onSubmit={() => void submit()} button={s.button} busy={busy} danger={step === 'takeBack'}>
      {step === 'approve' && <p className="small muted" style={{ margin: 0 }}>{r.asked.by} asked: “{r.reason}”</p>}
      {step === 'paid' ? (
        <>
          <Field label="Day it was sent">{(id) => <input id={id} type="date" className="input" value={paidOn} min={r.earliest ?? undefined} max={today} onChange={(e) => setPaidOn(e.target.value)} />}</Field>
          <Field label="Reference" hint="The bank’s or M-Pesa’s own, from the message or the statement.">{(id) => <input id={id} className="input mono" autoComplete="off" value={reference} maxLength={100} onChange={(e) => setReference(e.target.value)} />}</Field>
        </>
      ) : (mustSay || step === 'withdraw') && (
        <Field label={step === 'approve' ? 'How do you know they are owed it?' : step === 'withdraw' ? 'Why (if you like)' : 'Why'}>{(id) => <input id={id} className="input" value={words} maxLength={500} onChange={(e) => setWords(e.target.value)} />}</Field>
      )}
    </Frame>
  );
}
