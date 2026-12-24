'use client';

import { Check } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useEffect, useId, useRef, useState } from 'react';
import { ErrorNote } from '@/components/ErrorNote';
import { api, ApiError, signInRedirect, type PayoutList, type PayoutRow } from '@/lib/api';
import { formatDate } from '@/lib/money';
import { kes } from '@/lib/moneyIn';
import { payoutWords } from '@/lib/payouts';
import '@/app/payouts.css';

export interface PayoutAsk { kind: 'approve' | 'take_back' | 'same' | 'closed' | 'looked_into'; payout: PayoutRow }

const ASK: Record<PayoutAsk['kind'], { title: string; about: string; button: string; done: string; note: string }> = {
  approve: { title: 'Approve this payout', about: 'Check it against your bank statement or Paystack. Approving it puts it into the books.', button: 'Approve', done: 'is approved and in the books.', note: 'Note' },
  take_back: { title: 'Take this payout back', about: 'It was never in the books. Its payments can go into another payout.', button: 'Take it back', done: 'is taken back.', note: 'Note' },
  same: { title: 'Say it’s the same payout', about: 'The payments and the figures are the same. If the money is in another account than the books say, move it with a journal first.', button: 'It’s the same payout', done: 'is marked as the one recorded by hand.', note: 'What you found' },
  closed: { title: 'Close this payout', about: 'Axyon will never book it after this. If its money isn’t in the books yet, your accountant records it with a journal.', button: 'Close it', done: 'is closed.', note: 'Why nothing more is needed' },
  looked_into: { title: 'Say you’ve looked into it', about: 'It leaves your Home and stays marked as not seen at Paystack. If the money never came, your accountant puts the books right with a journal.', button: 'I’ve looked into it', done: 'is marked as looked into.', note: 'What you found' },
};

/**
 * A second person's decision about a payout: approving one recorded by hand (or turning it down), and
 * settling one that doesn't agree with Paystack. The API and the database decide who may; this only asks.
 */
export function DecisionSheet({ companyId, list, ask, onClose, onDone }: { companyId: string; list: PayoutList; ask: PayoutAsk; onClose: () => void; onDone: (said: string) => void }) {
  const router = useRouter();
  const ref = useRef<HTMLDialogElement>(null);
  const id = useId();
  const [note, setNote] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const { kind, payout: p } = ask;
  const w = ASK[kind];
  const mustSay = kind === 'approve' ? p.approvesOwn : kind !== 'take_back';
  const inIt = p.holds ? list.holding.items.filter((c) => p.holds!.includes(c.id)) : [];
  const why = kind === 'same' || kind === 'closed' ? payoutWords(p, list) : null;

  useEffect(() => {
    const d = ref.current;
    if (d && !d.open) d.showModal();
  }, []);

  async function send(path: string, body: object, said: string) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await api(`/v1/companies/${companyId}/payouts/${p.id}/${path}`, { method: 'POST', body });
      onDone(`${p.net === null ? 'The payout' : `The payout of ${kes(p.net)}`} ${said}`);
    } catch (err) {
      const to = signInRedirect(err);
      if (to) return router.replace(to);
      setError(err instanceof ApiError && err.code !== 'OFFLINE' ? err.message : 'Not saved: Axyon couldn’t be reached. Try again.');
    } finally {
      setBusy(false);
    }
  }
  const said = note.trim();
  function submit(e: React.FormEvent) {
    e.preventDefault();
    if (mustSay && said.length < 3) return setError(kind === 'approve' ? 'You recorded this payout and nobody else can approve it. Say how you know the money arrived.' : 'Say what you found, so it is clear later why this was closed.');
    if (kind === 'approve') void send('approval', { note: said }, w.done);
    else if (kind === 'take_back') void send('decline', { note: said }, w.done);
    else void send('decision', { decision: kind, note: said }, w.done);
  }
  const turnDown = () => (said.length < 3 ? setError('Say why in the note, so the person who recorded it knows what to change.') : void send('decline', { note: said }, 'is turned down.'));

  return (
    <dialog className="dialog sheet po-sheet" ref={ref} onClose={onClose} aria-labelledby={`${id}-t`}>
      <form className="dialog-body" noValidate onSubmit={submit}>
        <div className="stack" style={{ gap: 2 }}>
          <h2 className="heading" id={`${id}-t`}>{w.title}</h2>
          <p className="small muted">{kind === 'approve' && p.approvesOwn ? 'You recorded it, and nobody else can approve it. You are approving it alone, and it is recorded so.' : w.about}</p>
        </div>
        <ErrorNote message={error} />
        <dl className="facts po-facts">
          <div><dt>{kind === 'approve' || kind === 'take_back' || kind === 'looked_into' ? 'Recorded by' : 'Payout'}</dt><dd>{kind === 'same' || kind === 'closed' ? <>Paystack’s <span className="mono">{p.reference}</span></> : p.byHand}</dd></div>
          {p.net !== null && <div><dt>What arrived</dt><dd className="figure">{kes(p.net)}</dd></div>}
          <div><dt>Date</dt><dd>{formatDate(p.date)}</dd></div>
          {p.account && <div><dt>Into</dt><dd>{p.account}{p.holds && list.payoutAccount && list.payoutAccount.name !== p.account ? ` (Paystack pays into ${list.payoutAccount.name})` : ''}</dd></div>}
          {kind !== 'same' && kind !== 'closed' && p.reference && <div><dt>Paystack’s number</dt><dd className="mono">{p.reference}</dd></div>}
          {p.gross !== null && p.fees !== null && <div><dt>Clients paid</dt><dd>{kes(p.gross)}, less {kes(p.fees)} for Paystack</dd></div>}
        </dl>
        {why && <p className="small"><b>{why.what}</b> {why.next}</p>}
        {inIt.length > 0 && (
          <div className="field">
            <span className="label">Payments in it</span>
            <ul className="po-pick po-read">
              {inIt.map((c) => (
                <li key={c.id}>
                  <span style={{ minWidth: 0 }}>{c.client ?? 'Payment'}<span className="small muted" style={{ display: 'block' }}>{formatDate(c.date)}{c.invoice ? ` · ${c.invoice}` : ''}</span></span>
                  <span className="po-pick-end"><span className="figure">{kes(c.amount)}</span>{c.fee !== null && <span className="small muted" style={{ display: 'block' }}>less {kes(c.fee)}</span>}</span>
                </li>
              ))}
            </ul>
          </div>
        )}
        <div className="field">
          <label htmlFor={`${id}-note`}>{w.note}{mustSay ? '' : kind === 'approve' ? ' (needed to turn it down)' : ' (optional)'}</label>
          <textarea id={`${id}-note`} className="input" rows={2} maxLength={300} value={note} onChange={(e) => { setNote(e.target.value); setError(null); }} />
        </div>
        <div className="row sheet-actions" style={{ justifyContent: 'flex-end' }}>
          <button type="button" className="btn" onClick={() => ref.current?.close()}>Cancel</button>
          {kind === 'approve' && !p.approvesOwn && <button type="button" className="btn" disabled={busy} onClick={turnDown}>Turn it down</button>}
          <button className="btn btn-primary" disabled={busy}><Check size={16} aria-hidden /> {busy ? 'Saving…' : w.button}</button>
        </div>
      </form>
    </dialog>
  );
}
