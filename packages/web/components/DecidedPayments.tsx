'use client';

import Link from 'next/link';
import { useId, useState } from 'react';
import { AnswerDialog, IdentifyDialog, PlanDialog, UndoDialog, type Answer, type Decide } from '@/components/ArrivalDialogs';
import { openAgain } from '@/components/HeldPayments';
import { useCompany } from '@/components/Shell';
import type { DecidedPayments as Decided } from '@/lib/api';
import { formatDate } from '@/lib/money';
import { kes } from '@/lib/moneyIn';
import { useApi } from '@/lib/useApi';
import '@/app/inbox.css';

type Item = Decided['items'][number];
type Open = { what: 'answer'; answer: Answer } | { what: 'identify' | 'undo'; item: Item } | { what: 'plan'; decide: Decide };

const askWords = (q: NonNullable<Item['ask']>) =>
  q.outcome === 'transfer' ? `a transfer from ${q.account?.name ?? 'another account'}`
    : q.outcome === 'bank_charge' ? `${q.invoice} paid in full, with ${kes(q.charge ?? 0)} the bank kept`
      : `${(q.reasonWords ?? 'other money in').replace(/^./, (x) => x.toLowerCase())}, to ${q.account?.name} (${q.account?.code})`;
const WHY: Record<NonNullable<Item['reason']>, string> = {
  duplicate_of: 'The same payment as', test_payment: 'A test. No money moved.', provider_says_not_paid: 'The money never came.', before_opening_date: 'Already in the opening balances.',
  statement_withdrawn: 'The statement that showed it was withdrawn.', matched_elsewhere: 'Its statement line is matched to something else in the books.',
};

/**
 * Payments somebody has decided that are not a receipt in the list below: what waits for a second
 * person, what is parked, and, folded away, what was set aside or recorded with no invoice. Shown
 * only when there is any. To confirm gets its own place, and takes this in, with G2-07.
 */
export function DecidedPayments({ companyId, onChanged }: { companyId: string; onChanged: () => void }) {
  const { can } = useCompany();
  const from = (state: string) => (can('payments:view') ? `/v1/companies/${companyId}/arrivals/decided?state=${state}` : null);
  const waiting = useApi<Decided>(from('awaiting_approval'));
  const parked = useApi<Decided>(from('parked'));
  const aside = useApi<Decided>(from('set_aside'));
  const plain = useApi<Decided>(from('without_invoice'));
  const [open, setOpen] = useState<Open | null>(null);
  const [said, setSaid] = useState('');
  const id = useId();
  const base = `/c/${companyId}`;
  const lists = [waiting, parked, aside, plain];
  const rights = lists.find((l) => l.data)?.data;
  // Parked with an ask on it is under Waiting, once.
  const still = (parked.data?.items ?? []).filter((p) => !p.ask);
  const asks = waiting.data?.items ?? [];
  const away = aside.data?.items ?? [];
  const without = plain.data?.items ?? [];

  const close = () => setOpen(null);
  const done = (words: string) => {
    setOpen(null);
    setSaid(words);
    lists.forEach((l) => l.reload());
    onChanged();
  };
  if (!rights || asks.length + still.length + away.length + without.length === 0) return said ? <p className="sr-only" role="status">{said}</p> : null;
  const about = (p: Item) => ({ arrivalId: p.id, amount: p.amount, from: p.account.name, about: `${p.account.name} · ${formatDate(p.date)}` });
  const who = (p: Item) => (p.mine ? 'You' : p.by);
  const head = (p: Item) => <div className="who"><span className="figure">{kes(p.amount)}</span><span className="small muted">{p.account.name} · {formatDate(p.date)}</span></div>;
  const undo = (p: Item, label: string) => rights.canUndo && !p.paidOut && <button className="btn btn-sm btn-ghost" aria-label={`${label} ${kes(p.amount)} of ${formatDate(p.date)}`} onClick={() => setOpen({ what: 'undo', item: p })}>{label}</button>;

  return (
    <section className="card held-payments" aria-labelledby={`${id}-h`}>
      <h2 className="heading" id={`${id}-h`}>Waiting, parked and set aside</h2>
      <p className="small" role="status" style={{ margin: 0 }}>{said}</p>
      {asks.length > 0 && (
        <>
          <h3 className="label" id={`${id}-w`}>Waiting for approval</h3>
          <ul aria-labelledby={`${id}-w`}>
            {asks.map((p) => p.ask && (
              <li key={p.id}>
                {head(p)}
                <p className="small muted why">{who(p)} asked to record it as {askWords(p.ask)}.{p.words ? ` “${p.words}”` : ''}{p.mine ? ' Someone else has to approve it.' : ''}</p>
                <div className="do">
                  {p.mine ? (
                    <button className="btn btn-sm" aria-label={`Withdraw ${kes(p.amount)}`} onClick={() => setOpen({ what: 'answer', answer: { title: 'Withdraw what you asked?', lines: ['Nothing is recorded. The payment can be decided again.'], button: 'Withdraw it', path: `${p.id}/withdraw`, body: { askId: p.ask!.id }, said: 'Withdrawn. Nothing was recorded.' } })}>Withdraw</button>
                  ) : rights.canApprove && (
                    <>
                      <button className="btn btn-sm" aria-label={`Approve ${kes(p.amount)}`} onClick={() => setOpen({ what: 'answer', answer: { title: `Approve ${kes(p.amount)}?`, lines: [`${kes(p.amount)} of ${formatDate(p.date)} is recorded as ${askWords(p.ask!)}.`, `The entry is in ${p.by}’s name, approved by you.`], button: 'Approve', path: `${p.id}/approval`, body: { approve: true, askId: p.ask!.id }, said: `${kes(p.amount)} approved and recorded.` } })}>Approve</button>
                      <button className="btn btn-sm btn-ghost" aria-label={`Decline ${kes(p.amount)}`} onClick={() => setOpen({ what: 'answer', answer: { title: `Decline ${kes(p.amount)}?`, lines: [`Nothing is recorded. The payment can be decided again, and ${p.by} sees why.`], button: 'Decline', reason: 'note', path: `${p.id}/approval`, body: { approve: false, askId: p.ask!.id }, said: 'Declined. Nothing was recorded.' } })}>Decline</button>
                    </>
                  )}
                </div>
              </li>
            ))}
          </ul>
        </>
      )}
      {still.length > 0 && (
        <>
          <h3 className="label" id={`${id}-p`}>Parked, not yet identified</h3>
          <ul aria-labelledby={`${id}-p`}>
            {still.map((p) => (
              <li key={p.id}>
                {head(p)}
                <p className="small muted why">{p.paidOut ? 'Paystack has paid it out to you. ' : ''}In the books as money nobody has identified. It isn’t income yet.</p>
                <div className="do">
                  {rights.canConfirm && <button className="btn btn-sm" aria-label={`Say what ${kes(p.amount)} was`} onClick={() => setOpen({ what: 'identify', item: p })}>Say what it was</button>}
                  {undo(p, 'Undo')}
                </div>
              </li>
            ))}
          </ul>
        </>
      )}
      {without.length > 0 && (
        <details>
          <summary className="small">Recorded without an invoice: {without.length}</summary>
          <ul>
            {without.map((p) => <li key={p.id}>{head(p)}<p className="small muted why">{p.became ?? 'Other money in'}. {who(p)} recorded it.</p><div className="do">{undo(p, 'Undo')}</div></li>)}
          </ul>
        </details>
      )}
      {away.length > 0 && (
        <details>
          <summary className="small">Set aside, nothing recorded: {away.length}</summary>
          <ul>
            {away.map((p) => (
              <li key={p.id}>
                {head(p)}
                <p className="small muted why">{p.reason && WHY[p.reason]}{p.reason === 'duplicate_of' && <> {p.sameAs?.receipt ? <Link className="mono" href={`${base}/money-in/${p.sameAs.receipt.id}`}>{p.sameAs.receipt.number ?? 'the one recorded'}</Link> : 'another one recorded'}.</>} {who(p)} set it aside.</p>
                <div className="do">{rights.canUndo && p.canReopen && <button className="btn btn-sm btn-ghost" aria-label={`Open ${kes(p.amount)} of ${formatDate(p.date)} again`} onClick={() => setOpen({ what: 'answer', answer: openAgain(p.id, p.amount) })}>Open it again</button>}</div>
              </li>
            ))}
          </ul>
        </details>
      )}

      {open?.what === 'answer' && <AnswerDialog companyId={companyId} open={open.answer} onClose={close} onDone={done} />}
      {open?.what === 'identify' && (
        <IdentifyDialog companyId={companyId} {...about(open.item)} onClose={() => setOpen((o) => (o?.what === 'identify' ? null : o))} onNext={(d) => setOpen({ what: 'plan', decide: { ...about(open.item), ...d } })} />
      )}
      {open?.what === 'plan' && <PlanDialog companyId={companyId} open={open.decide} onClose={close} onDone={done} />}
      {open?.what === 'undo' && <UndoDialog companyId={companyId} arrivalId={open.item.id} amount={open.item.amount} onClose={close} onDone={(goes) => done(goes === 'parked' ? 'Undone. It is parked until somebody says what it was for.' : 'Undone. It waits to be confirmed again, on the Invoices page.')} />}
    </section>
  );
}
