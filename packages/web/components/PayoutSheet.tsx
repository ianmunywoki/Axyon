'use client';

import { Landmark } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { ErrorNote } from '@/components/ErrorNote';
import { newKey } from '@/components/PaymentSheet';
import { api, ApiError, signInRedirect, type PayoutList } from '@/lib/api';
import { formatDate, parseMoney, todayIso } from '@/lib/money';
import { kes } from '@/lib/moneyIn';
import { proposePayout } from '@/lib/payouts';
import { plural } from '@/lib/viz/format';
import '@/app/payouts.css';

/**
 * Record a Paystack payout by hand, for when Paystack can't be asked. The person types what arrived;
 * Axyon proposes the payments that come to exactly that after Paystack's fees, and they can change it.
 * Nothing is saved unless the two agree to the cent. The key makes a second press harmless.
 */
export function PayoutSheet({ companyId, list, onClose, onRecorded }: { companyId: string; list: PayoutList; onClose: () => void; onRecorded: (net: number) => void }) {
  const router = useRouter();
  const ref = useRef<HTMLDialogElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const id = useId();
  const today = todayIso();
  const [requestKey] = useState(newKey);
  const [amount, setAmount] = useState('');
  const [reference, setReference] = useState('');
  const [date, setDate] = useState(today);
  const [account, setAccount] = useState(list.payoutAccount?.id ?? list.accounts[0]?.id ?? '');
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  const [touched, setTouched] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // What is already in a payout waiting for approval can't be in another.
  const taken = useMemo(() => new Set(list.payouts.flatMap((p) => p.holds ?? [])), [list]);
  const items = useMemo(() => list.holding.items.filter((c) => !taken.has(c.id)).sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id)), [list, taken]);

  useEffect(() => {
    const d = ref.current;
    if (d && !d.open) d.showModal();
  }, []);

  // Bring the first payment Axyon proposes into sight, inside the list only.
  const firstPicked = touched ? -1 : items.findIndex((c) => chosen.has(c.id));
  useEffect(() => {
    const row = listRef.current?.children[firstPicked] as HTMLElement | undefined;
    if (listRef.current && row) listRef.current.scrollTop = row.offsetTop - 4;
  }, [firstPicked]);

  const cents = parseMoney(amount);
  const typeAmount = (v: string) => {
    setAmount(v);
    setError(null);
    // Axyon's proposal follows the amount until the person has ticked something themselves.
    if (!touched) setChosen(new Set(proposePayout(items, parseMoney(v) ?? 0) ?? []));
  };
  const picked = items.filter((c) => chosen.has(c.id));
  const gross = picked.reduce((t, c) => t + c.amount, 0);
  const fees = picked.reduce((t, c) => t + (c.fee ?? 0), 0);
  const agrees = cents !== null && picked.length > 0 && gross - fees === cents;
  const accountName = list.accounts.find((a) => a.id === account)?.name ?? '';

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    if (cents === null) return setError('Enter what arrived in your account, for example 111,000.');
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(reference.trim())) return setError('Enter Paystack’s number for the payout: letters and digits, without spaces. It is in Paystack, under Payouts.');
    if (!picked.length) return setError('Choose the payments this payout holds.');
    if (!agrees) return setError(`These payments come to ${kes(gross - fees)} after Paystack’s fees, not ${kes(cents)}. Check which ones are in the payout.`);
    setBusy(true);
    setError(null);
    try {
      await api(`/v1/companies/${companyId}/payouts`, { method: 'POST', body: { date, moneyAccountId: account, amount: cents, payments: picked.map((c) => c.id), reference: reference.trim(), requestKey } });
      onRecorded(cents);
    } catch (err) {
      const to = signInRedirect(err);
      if (to) return router.replace(to);
      setError(err instanceof ApiError && err.code !== 'OFFLINE' ? err.message : 'Not saved: Axyon couldn’t be reached. Try again: the same payout won’t be recorded twice.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <dialog className="dialog sheet po-sheet" ref={ref} onClose={onClose} aria-labelledby={`${id}-t`}>
      <form className="dialog-body" noValidate onSubmit={submit}>
        <div className="stack" style={{ gap: 2 }}>
          <h2 className="heading" id={`${id}-t`}>Record a Paystack payout</h2>
          <p className="small muted">Axyon records payouts by itself when it can ask Paystack. Use this when it can’t. It goes into the books once someone else approves it.</p>
        </div>
        <ErrorNote message={error} />
        <div className="field">
          <label htmlFor={`${id}-amount`}>What arrived in your account</label>
          <div className="input-prefix">
            <span aria-hidden>KES</span>
            <input id={`${id}-amount`} className="input mono num" inputMode="decimal" autoComplete="off" autoFocus value={amount} onChange={(e) => typeAmount(e.target.value)} />
          </div>
        </div>
        <div className="grid-2 sheet-grid">
          <div className="field">
            <label htmlFor={`${id}-reference`}>Paystack’s number</label>
            <input id={`${id}-reference`} className="input mono" autoComplete="off" autoCapitalize="off" spellCheck={false} maxLength={64} value={reference} onChange={(e) => { setReference(e.target.value); setError(null); }} />
          </div>
          <div className="field">
            <label htmlFor={`${id}-date`}>Date of the payout</label>
            <input id={`${id}-date`} type="date" className="input" value={date} max={today} onChange={(e) => setDate(e.target.value)} />
          </div>
          <div className="field">
            <label htmlFor={`${id}-account`}>Account</label>
            <select id={`${id}-account`} className="input" value={account} onChange={(e) => setAccount(e.target.value)}>
              {list.accounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
            </select>
          </div>
        </div>
        <p className="small muted">Give the number and the day as Paystack shows them, under Payouts. When Axyon can ask Paystack again it checks the number, the day, the amount and the account.</p>
        <fieldset className="field" style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
          <legend className="label">Payments in it</legend>
          <ul className="po-pick" ref={listRef}>
            {items.map((c) => (
              <li key={c.id}>
                <label>
                  <input type="checkbox" checked={chosen.has(c.id)} disabled={c.fee === null}
                    onChange={(e) => {
                      setTouched(true);
                      setError(null);
                      setChosen((s) => { const n = new Set(s); if (e.target.checked) n.add(c.id); else n.delete(c.id); return n; });
                    }} />
                  <span style={{ minWidth: 0 }}>
                    {c.client ?? 'Payment'}
                    <span className="small muted" style={{ display: 'block' }}>{formatDate(c.date)}{c.invoice ? ` · ${c.invoice}` : ''}</span>
                  </span>
                  <span className="po-pick-end">
                    <span className="figure">{kes(c.amount)}</span>
                    <span className="small muted" style={{ display: 'block' }}>{c.fee === null ? 'fee not known' : `less ${kes(c.fee)}`}</span>
                  </span>
                </label>
              </li>
            ))}
          </ul>
          {items.some((c) => c.fee === null) && <span className="hint">A payment typed in by hand has no fee from Paystack yet, so it can only go out when Axyon can ask Paystack.</span>}
        </fieldset>
        <section className="soft-box" aria-label="What will happen" aria-live="polite">
          <div className="small" style={{ fontWeight: 600, marginBottom: 4 }}>{picked.length ? `${plural(picked.length, 'payment')}: ${kes(gross)}, less ${kes(fees)} for Paystack, is ${kes(gross - fees)}` : 'Type what arrived and Axyon finds the payments that come to it'}</div>
          {agrees && <div className="small" style={{ color: 'var(--ink-soft)' }}>Once approved, {kes(cents)} goes into {accountName}, and {kes(fees)} is recorded as payment processing fees.</div>}
          {cents !== null && picked.length === 0 && items.length > 0 && <div className="small" style={{ color: 'var(--ink-soft)' }}>No payments in a row come to {kes(cents)}. Tick the ones Paystack lists for this payout.</div>}
        </section>
        <div className="row sheet-actions" style={{ justifyContent: 'flex-end' }}>
          <button type="button" className="btn" onClick={() => ref.current?.close()}>Cancel</button>
          <button className="btn btn-primary" disabled={busy}><Landmark size={16} aria-hidden /> {busy ? 'Sending…' : 'Send for approval'}</button>
        </div>
      </form>
    </dialog>
  );
}
