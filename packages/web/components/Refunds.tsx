'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useId, useState } from 'react';
import { AskRefundDialog, RefundDialog, TakeBackDialog } from '@/components/CreditDialogs';
import { ErrorNote } from '@/components/ErrorNote';
import { useCompany } from '@/components/Shell';
import type { ClientCredit as Credit, Refund } from '@/lib/api';
import { REFUND_STATE, refundLine, type RefundStep } from '@/lib/credits';
import { CHANNELS } from '@/lib/labels';
import { formatDate } from '@/lib/money';
import { kes } from '@/lib/moneyIn';
import { useApi } from '@/lib/useApi';
import '@/app/inbox.css';

/** One refund: how much, to whom, where it stands, and what this person may do about it. */
function RefundItem({ r, client, onStep }: { r: Refund; client: boolean; onStep: (r: Refund, step: RefundStep) => void }) {
  const { can } = useCompany();
  const { companyId } = useParams<{ companyId: string }>();
  const name = `${kes(r.amount)} to ${r.client.name}`;
  const button = (step: RefundStep, label: string, plain = false) => <button className={`btn btn-sm${plain ? ' btn-ghost' : ''}`} aria-label={`${label}: ${name}`} onClick={() => onStep(r, step)}>{label}</button>;
  const state = REFUND_STATE[r.state];
  return (
    <li>
      <div className="who">
        <span className="figure">{kes(r.amount)}</span>
        {client && (can('clients:view') ? <Link href={`/c/${companyId}/clients/${r.client.id}`}>{r.client.name}</Link> : <span>{r.client.name}</span>)}
        <span className={`chip tone-${state.tone}`}><span className="dot" aria-hidden />{state.label}</span>
      </div>
      <p className="small muted why">{refundLine(r)}</p>
      <div className="do">
        {r.can.approve && button('approve', 'Approve')}
        {r.can.pay && !r.lapsed && button('paid', 'I’ve paid it')}
        {r.can.decline && button('decline', 'Decline', true)}
        {r.can.withdraw && button('withdraw', 'Withdraw', true)}
        {r.can.takeBack && button('takeBack', 'Undo refund', true)}
      </div>
    </li>
  );
}

/** Refunds on Money in: those that wait, and, folded away, those that ended. Shown only when there are any. */
export function Refunds({ onChanged }: { onChanged: () => void }) {
  const { can } = useCompany();
  const { companyId } = useParams<{ companyId: string }>();
  const see = can('payments:view');
  const open = useApi<{ items: Refund[] }>(see ? `/v1/companies/${companyId}/refunds?state=open` : null);
  const done = useApi<{ items: Refund[] }>(see ? `/v1/companies/${companyId}/refunds?state=done` : null);
  const [step, setStep] = useState<{ r: Refund; step: RefundStep } | null>(null);
  const [said, setSaid] = useState('');
  const id = useId();
  const [waits, ended] = [open.data?.items ?? [], done.data?.items ?? []];
  if (waits.length + ended.length === 0) return null;
  const onStep = (r: Refund, s: RefundStep) => setStep({ r, step: s });
  return (
    <section className="card held-payments" aria-labelledby={`${id}-h`}>
      <h2 className="heading" id={`${id}-h`}>Refunds to clients</h2>
      <p className="small" role="status" style={{ margin: 0 }}>{said}</p>
      {waits.length > 0 && <ul>{waits.map((r) => <RefundItem key={r.id} r={r} client onStep={onStep} />)}</ul>}
      {ended.length > 0 && (
        <details>
          <summary className="small">Finished refunds: {ended.length}</summary>
          <ul>{ended.map((r) => <RefundItem key={r.id} r={r} client onStep={onStep} />)}</ul>
        </details>
      )}
      {step && <RefundDialog key={step.r.id + step.step} companyId={companyId} refund={step.r} step={step.step} onClose={() => setStep(null)} onDone={(words) => { setStep(null); setSaid(words); open.reload(); done.reload(); onChanged(); }} />}
    </section>
  );
}

type Open = { what: 'refund'; credit: Credit['credits'][number] } | { what: 'back'; use: Credit['uses'][number] } | { what: 'step'; r: Refund; step: RefundStep };

/** A client's credit, on their page: what is left, where it came from, and where it went. Shown only when they have had any. */
export function ClientCredit({ clientId, onChanged }: { clientId: string; onChanged: () => void }) {
  const { can } = useCompany();
  const { companyId } = useParams<{ companyId: string }>();
  const { data: c, error, reload } = useApi<Credit>(can('payments:view') ? `/v1/companies/${companyId}/clients/${clientId}/credit` : null);
  const [open, setOpen] = useState<Open | null>(null);
  const [said, setSaid] = useState('');
  const id = useId();
  if (error) return <ErrorNote message={error} />;
  if (!c || c.credits.length + c.uses.length + c.refunds.length === 0) return null;
  const has = c.credits.filter((x) => x.left > 0);
  const waits = c.refunds.filter((r) => r.state === 'asked' || r.state === 'approved');
  const ended = c.refunds.filter((r) => !waits.includes(r));
  const held = waits.reduce((t, r) => t + r.amount, 0);
  const close = () => setOpen(null);
  const done = (words: string) => { setOpen(null); setSaid(words); reload(); onChanged(); };
  const onStep = (r: Refund, step: RefundStep) => setOpen({ what: 'step', r, step });
  const invoice = (i: { id: string; number: string }) => (can('invoices:view') ? <Link className="mono" href={`/c/${companyId}/invoices/${i.id}`}>{i.number}</Link> : <span className="mono">{i.number}</span>);
  return (
    <section className="card held-payments" aria-labelledby={`${id}-h`}>
      <h2 className="heading" id={`${id}-h`}>Credit</h2>
      <p style={{ margin: 0 }}>
        {c.left > 0 ? <><b className="figure">{kes(c.left)}</b> <span className="muted">they have paid you and not used yet. It can pay any of their unpaid invoices: open one, and choose “Use their credit”.</span></> : <span className="muted">Nothing left. It was all used on invoices or paid back.</span>}
        {held > 0 && <span className="muted"> {kes(held)} more is set aside for refunds.</span>}
      </p>
      <p className="small" role="status" style={{ margin: 0 }}>{said}</p>
      {has.length > 0 && (
        <ul>
          {has.map((x) => (
            <li key={x.id}>
              <div className="who"><span className="figure">{kes(x.left)}</span><span className="small muted">{x.left < x.amount && `left of ${kes(x.amount)} · `}came {formatDate(x.date)} by {CHANNELS[x.channel]}{x.reference && <> · <span className="mono">{x.reference}</span></>}</span></div>
              {!x.refundable && <p className="small muted why">It came through Paystack, so you can’t pay it back from here yet. It can still pay an invoice.</p>}
              {c.canUse && x.refundable && <div className="do"><button className="btn btn-sm btn-ghost" aria-label={`Pay back ${kes(x.left)} of ${formatDate(x.date)}`} onClick={() => setOpen({ what: 'refund', credit: x })}>Pay it back</button></div>}
            </li>
          ))}
        </ul>
      )}
      {waits.length > 0 && <><h3 className="label" id={`${id}-w`}>Refunds waiting</h3><ul aria-labelledby={`${id}-w`}>{waits.map((r) => <RefundItem key={r.id} r={r} client={false} onStep={onStep} />)}</ul></>}
      {c.uses.length + ended.length > 0 && (
        <details>
          <summary className="small">Where it went: {c.uses.length + ended.length}</summary>
          <ul>
            {c.uses.map((u) => (
              <li key={u.receiptId}>
                <div className="who"><span className="figure" style={u.reversed ? { textDecoration: 'line-through', color: 'var(--ink-muted)' } : undefined}>{kes(u.amount)}</span><span className="small muted">used on {invoice(u.invoice)} · {formatDate(u.date)}{u.by && ` · ${u.by}`}</span></div>
                {u.reversed && <p className="small muted why">Taken back{u.reversed.reason ? `: “${u.reversed.reason}”` : ''}.</p>}
                {u.canTakeBack && <div className="do"><button className="btn btn-sm btn-ghost" aria-label={`Take back ${kes(u.amount)} from ${u.invoice.number}`} onClick={() => setOpen({ what: 'back', use: u })}>Take it back</button></div>}
              </li>
            ))}
            {ended.map((r) => <RefundItem key={r.id} r={r} client={false} onStep={onStep} />)}
          </ul>
        </details>
      )}
      {open?.what === 'refund' && <AskRefundDialog companyId={companyId} credit={open.credit} accounts={c.accounts} client={c.client.name} onClose={close} onDone={done} />}
      {open?.what === 'back' && <TakeBackDialog companyId={companyId} use={{ receiptId: open.use.receiptId, amount: open.use.amount, invoice: open.use.invoice.number, date: open.use.date }} onClose={close} onDone={done} />}
      {open?.what === 'step' && <RefundDialog key={open.r.id + open.step} companyId={companyId} refund={open.r} step={open.step} onClose={close} onDone={done} />}
    </section>
  );
}
