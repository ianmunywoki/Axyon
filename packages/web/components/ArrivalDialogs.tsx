'use client';

import { useEffect, useId, useRef, useState } from 'react';
import { ErrorNote } from '@/components/ErrorNote';
import { api, ApiError, type ArrivalChoices, type ArrivalPlan, type UndoPlan } from '@/lib/api';
import { kes } from '@/lib/moneyIn';
import { newKey } from '@/lib/requestKey';
import { useApi } from '@/lib/useApi';
import '@/app/inbox.css';

// The dialogs that decide a payment, and take a decision back. Each says what will happen in the
// server's words before anything is saved; amounts, dates and accounts are never the page's to send.

const OFFLINE = 'Not saved: Axyon couldn’t be reached. Try again: it won’t be done twice.';
const WORDS = 10;

/** A dialog that opens as it appears. */
function useDialog() {
  const ref = useRef<HTMLDialogElement>(null);
  const id = useId();
  useEffect(() => {
    if (ref.current && !ref.current.open) ref.current.showModal();
  }, []);
  return { ref, id, close: () => ref.current?.close() };
}

function What({ lines }: { lines: string[] }) {
  return (
    <section className="soft-box" aria-label="What will happen">
      <div className="small" style={{ fontWeight: 600, marginBottom: 4 }}>What will happen</div>
      <ul className="held-plan small" style={{ color: 'var(--ink-soft)' }}>{lines.map((l) => <li key={l}>{l.replace(/KES (?=\d)/g, 'KES\u00a0')}</li>)}</ul>
    </section>
  );
}

export interface Decide { arrivalId: string; amount: number; /** "Ushanga Craft · M-Pesa · 8 Dec 2026" */ about: string; from: string; title: string; confirm: string; said: string; body: Record<string, unknown> }

/** What will happen, then the one button that does it. */
export function PlanDialog({ companyId, open, onClose, onDone }: { companyId: string; open: Decide; onClose: () => void; onDone: (words: string) => void }) {
  const { ref, id, close } = useDialog();
  const path = `/v1/companies/${companyId}/arrivals/${open.arrivalId}`;
  const [plan, setPlan] = useState<ArrivalPlan | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [checked, setChecked] = useState(false);
  const [words, setWords] = useState('');
  const [busy, setBusy] = useState(false);
  // One key for this decision, kept through retries, so it is made once.
  const [requestKey, setRequestKey] = useState(newKey);

  useEffect(() => {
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
    if (plan.needsWords && words.trim().length < WORDS) return setError(`Say why, in at least ${WORDS} letters. It stays on the record.`);
    setBusy(true);
    setError(null);
    try {
      const r = await api<{ waiting?: boolean }>(`${path}/confirm`, { method: 'POST', body: { ...open.body, stamp: plan.stamp, requestKey, ...(plan.needsWords ? { words: words.trim() } : {}), ...(checked ? { checked: true } : {}) } });
      onDone(r.waiting ? `${kes(open.amount)} waits for a second person. You’ll find it under Money in.` : open.said);
    } catch (err) {
      if (err instanceof ApiError) {
        const fresh = err.details?.plan as ArrivalPlan | undefined;
        if (fresh) setPlan(fresh);
        if (err.code !== 'OFFLINE') setRequestKey(newKey());
        setError(err.code === 'OFFLINE' ? OFFLINE : err.message);
      } else setError('Not saved. Try again: it won’t be recorded twice.');
      setBusy(false);
    }
  }

  return (
    <dialog className="dialog" ref={ref} onClose={onClose} aria-labelledby={`${id}-t`}>
      <div className="dialog-body">
        <h2 className="heading" id={`${id}-t`}>{open.title}</h2>
        <p className="muted" style={{ margin: 0 }}>{open.about}</p>
        <ErrorNote message={error} />
        {plan ? <What lines={plan.lines} /> : !error && <p className="small muted">Working it out…</p>}
        {plan?.needsCheck && (
          <label className="row small" style={{ gap: 8, alignItems: 'flex-start' }}>
            <input type="checkbox" checked={checked} onChange={(e) => setChecked(e.target.checked)} style={{ marginTop: 3 }} />
            <span>I found this payment in our {open.from} account. {open.from} hasn’t confirmed it to Axyon.</span>
          </label>
        )}
        {plan?.needsWords && (
          <div className="field">
            <label htmlFor={`${id}-w`}>How do you know?</label>
            <input id={`${id}-w`} className="input" value={words} maxLength={500} onChange={(e) => setWords(e.target.value)} />
            <span className="hint">A few words, kept with the payment.</span>
          </div>
        )}
        <div className="row" style={{ justifyContent: 'flex-end' }}>
          <button className="btn" onClick={close}>{plan ? 'Cancel' : 'Close'}</button>
          {plan && <button className="btn btn-primary" disabled={busy || (plan.needsCheck && !checked)} onClick={() => void confirm()}>{busy ? 'Saving…' : plan.waits ? 'Ask for approval' : open.confirm}</button>}
        </div>
      </div>
    </dialog>
  );
}

type Kind = 'invoice' | 'credit' | 'charge' | 'other' | 'transfer' | 'park';
const KINDS: Record<Kind, string> = {
  invoice: 'A client paid an invoice',
  charge: 'A client paid an invoice, and the bank kept a charge',
  credit: 'A client’s money, for later',
  other: 'Other money in, not from a client’s invoice',
  transfer: 'We moved it from another of our accounts',
  park: 'We don’t know yet',
};

/** Say what a payment was. It only collects the answer: the plan that follows says what it does. */
export function IdentifyDialog({ companyId, arrivalId, amount, about, onClose, onNext }: { companyId: string; arrivalId: string; amount: number; about: string; onClose: () => void; onNext: (d: Pick<Decide, 'title' | 'confirm' | 'said' | 'body'>) => void }) {
  const { ref, id, close } = useDialog();
  const { data: c, error } = useApi<ArrivalChoices>(`/v1/companies/${companyId}/arrivals/${arrivalId}/choices`);
  const [kind, setKind] = useState<Kind | null>(null);
  const [pick, setPick] = useState('');
  const [account, setAccount] = useState('');
  const offered = c ? (Object.keys(KINDS) as Kind[]).filter((k) => ({
    invoice: c.invoices.length > 0, charge: c.bank && c.invoices.length > 0, credit: c.clients.length > 0, other: c.reasons.length > 0, transfer: c.from.length > 0, park: !c.parked,
  })[k]) : [];
  const reason = kind === 'other' ? c?.reasons.find((r) => r.key === pick) : undefined;
  const ready = kind === 'park' || (!!pick && (!reason?.accounts || !!account));

  function next() {
    if (!kind || !ready) return;
    const sum = kes(amount);
    const record = { title: `Record ${sum}?`, confirm: 'Record it', said: `${sum} recorded.` };
    onNext({
      invoice: { ...record, body: { outcome: 'invoices', invoiceIds: [pick] } },
      charge: { ...record, body: { outcome: 'bank_charge', invoiceIds: [pick] } },
      credit: { title: `Keep ${sum} as credit?`, confirm: 'Keep as credit', said: `${sum} kept as credit.`, body: { outcome: 'client_credit', clientId: pick } },
      other: { ...record, body: { outcome: 'other', reason: pick, ...(account ? { account } : {}) } },
      transfer: { ...record, body: { outcome: 'transfer', otherAccountId: pick } },
      park: PARK(sum),
    }[kind]);
  }

  const options = !c || !kind ? [] : kind === 'credit' ? c.clients.map((x) => [x.id, x.name]) : kind === 'other' ? c.reasons.map((x) => [x.key, x.words]) : kind === 'transfer' ? c.from.map((x) => [x.id, x.name])
    : kind === 'park' ? [] : c.invoices.map((x) => [x.id, `${x.number} · ${x.client} · owes ${kes(x.owed)}`]);
  return (
    <dialog className="dialog" ref={ref} onClose={onClose} aria-labelledby={`${id}-t`}>
      <form className="dialog-body" onSubmit={(e) => { e.preventDefault(); next(); }}>
        <h2 className="heading" id={`${id}-t`}>What was {kes(amount)}?</h2>
        <p className="muted" style={{ margin: 0 }}>{about}</p>
        <ErrorNote message={error} />
        {!c && !error && <p className="small muted">Loading…</p>}
        {c && (
          <fieldset className="held-choices">
            <legend className="sr-only">What it was</legend>
            {offered.map((k) => (
              <label key={k}><input type="radio" name={`${id}-kind`} checked={kind === k} onChange={() => { setKind(k); setPick(''); setAccount(''); }} /> <span>{KINDS[k]}</span></label>
            ))}
          </fieldset>
        )}
        {options.length > 0 && (
          <div className="field">
            <label htmlFor={`${id}-p`}>{kind === 'credit' ? 'Client' : kind === 'other' ? 'What it was' : kind === 'transfer' ? 'It came from' : 'Invoice'}</label>
            <select id={`${id}-p`} className="input" value={pick} onChange={(e) => { setPick(e.target.value); setAccount(''); }}>
              <option value="">Choose…</option>
              {options.map(([v, label]) => <option key={v} value={v}>{label}</option>)}
            </select>
          </div>
        )}
        {reason?.accounts && (
          <div className="field">
            <label htmlFor={`${id}-a`}>{reason.key === 'kra_refund' ? 'Which tax' : 'Where you first recorded the cost'}</label>
            <select id={`${id}-a`} className="input" value={account} onChange={(e) => setAccount(e.target.value)}>
              <option value="">Choose…</option>
              {reason.accounts.map((x) => <option key={x.code} value={x.code}>{x.name}</option>)}
            </select>
          </div>
        )}
        <div className="row" style={{ justifyContent: 'flex-end' }}>
          <button type="button" className="btn" onClick={close}>Cancel</button>
          <button className="btn btn-primary" disabled={!ready}>See what will happen</button>
        </div>
      </form>
    </dialog>
  );
}

/** Money nobody knows yet: in the books, and nobody's. */
export const PARK = (sum: string) => ({ title: `Park ${sum}?`, confirm: 'Park it', said: `${sum} is parked. You’ll find it under Money in.`, body: { outcome: 'park' } });

/** Take a decision back: what that does, and why. */
export function UndoDialog({ companyId, arrivalId, amount, onClose, onDone }: { companyId: string; arrivalId: string; amount: number; onClose: () => void; onDone: (goes: UndoPlan['goes']) => void }) {
  const { ref, id, close } = useDialog();
  const path = `/v1/companies/${companyId}/arrivals/${arrivalId}/undo`;
  const [plan, setPlan] = useState<UndoPlan | null>(null);
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true;
    api<UndoPlan>(`${path}/plan`, { method: 'POST', body: {} })
      .then((p) => { if (live) setPlan(p); })
      .catch((err: unknown) => { if (live) setError(err instanceof ApiError ? err.message : 'Axyon couldn’t work this out. Close it and try again.'); });
    return () => { live = false; };
  }, [path]);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!plan || busy) return;
    if (reason.trim().length < 3) return setError('Say why, for example “put against the wrong invoice”.');
    setBusy(true);
    setError(null);
    try {
      await api(path, { method: 'POST', body: { reason: reason.trim(), stamp: plan.stamp } });
      onDone(plan.goes);
    } catch (err) {
      const fresh = err instanceof ApiError ? (err.details?.plan as UndoPlan | undefined) : undefined;
      if (fresh) setPlan(fresh);
      setError(err instanceof ApiError ? (err.code === 'OFFLINE' ? OFFLINE : err.message) : 'Not undone. Try again.');
      setBusy(false);
    }
  }

  return (
    <dialog className="dialog" ref={ref} onClose={onClose} aria-labelledby={`${id}-t`}>
      <form className="dialog-body" onSubmit={submit}>
        <h2 className="heading" id={`${id}-t`}>Undo {kes(plan?.amount ?? amount)}?</h2>
        <ErrorNote message={error} />
        {plan ? <What lines={plan.lines} /> : !error && <p className="small muted">Working it out…</p>}
        {plan && (
          <div className="field">
            <label htmlFor={`${id}-r`}>Why</label>
            <input id={`${id}-r`} className="input" value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} />
            <span className="hint">Kept with the payment and in the audit log. Nothing is deleted.</span>
          </div>
        )}
        <div className="row" style={{ justifyContent: 'flex-end' }}>
          <button type="button" className="btn" onClick={close}>{plan ? 'Cancel' : 'Close'}</button>
          {plan && <button className="btn btn-danger" disabled={busy}>{busy ? 'Undoing…' : 'Undo it'}</button>}
        </div>
      </form>
    </dialog>
  );
}

export interface Answer { title: string; lines: string[]; button: string; /** The reason's field in what is sent; absent when none is asked. */ reason?: string; path: string; body: Record<string, unknown>; said: string }

/** One answer about a payment: approve, decline, withdraw, or open again. */
export function AnswerDialog({ companyId, open, onClose, onDone }: { companyId: string; open: Answer; onClose: () => void; onDone: (words: string) => void }) {
  const { ref, id, close } = useDialog();
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [requestKey] = useState(newKey);
  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    if (open.reason && reason.trim().length < 3) return setError('Say why, in a few words.');
    setBusy(true);
    setError(null);
    try {
      await api(`/v1/companies/${companyId}/arrivals/${open.path}`, { method: 'POST', body: { ...open.body, requestKey, ...(open.reason ? { [open.reason]: reason.trim() } : {}) } });
      onDone(open.said);
    } catch (err) {
      setError(err instanceof ApiError ? (err.code === 'OFFLINE' ? OFFLINE : err.message) : 'Not saved. Try again.');
      setBusy(false);
    }
  }
  return (
    <dialog className="dialog" ref={ref} onClose={onClose} aria-labelledby={`${id}-t`}>
      <form className="dialog-body" onSubmit={submit}>
        <h2 className="heading" id={`${id}-t`}>{open.title}</h2>
        <ErrorNote message={error} />
        <What lines={open.lines} />
        {open.reason && (
          <div className="field">
            <label htmlFor={`${id}-r`}>Why</label>
            <input id={`${id}-r`} className="input" value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} />
          </div>
        )}
        <div className="row" style={{ justifyContent: 'flex-end' }}>
          <button type="button" className="btn" onClick={close}>Cancel</button>
          <button className="btn btn-primary" disabled={busy}>{busy ? 'Saving…' : open.button}</button>
        </div>
      </form>
    </dialog>
  );
}
