'use client';

import { CircleCheck, Printer, Undo2 } from 'lucide-react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useRef, useState } from 'react';
import { UndoDialog } from '@/components/ArrivalDialogs';
import { BackLink } from '@/components/Connected';
import { TakeBackDialog } from '@/components/CreditDialogs';
import { ErrorNote } from '@/components/ErrorNote';
import { InvoiceDocument } from '@/components/InvoiceDocument';
import { useCompany } from '@/components/Shell';
import { api, ApiError, signInRedirect, type ReceiptDetail } from '@/lib/api';
import { issuedAs } from '@/lib/issued';
import { CHANNELS, MATCH } from '@/lib/labels';
import { formatDate } from '@/lib/money';
import { kes } from '@/lib/moneyIn';
import { useApi } from '@/lib/useApi';
import { useDocAssets } from '@/lib/useDocAssets';
import { receiptDoc } from './receiptDoc';
import { PageSkeleton } from '@/components/Skeleton';

const when = (iso: string) => new Date(iso).toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'Africa/Nairobi' });

/** One payment: its receipt as the client would get it, and, for someone allowed to, a way to reverse it. */
export default function ReceiptPage() {
  const { companyId, receiptId } = useParams<{ companyId: string; receiptId: string }>();
  const { look, logoUrl } = useCompany();
  const { company } = useDocAssets(companyId);
  const { data: r, error, setData, reload } = useApi<ReceiptDetail>(`/v1/companies/${companyId}/receipts/${receiptId}`);
  const [reversing, setReversing] = useState(false);
  const [undoing, setUndoing] = useState(false);
  const [takingBack, setTakingBack] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const base = `/c/${companyId}`;

  if (error) return <main className="page"><ErrorNote message={error} /></main>;
  if (!r) return <PageSkeleton />;
  const withheld = r.withheldIncomeTax + r.withheldVat;

  return (
    <main className="invoice-view">
      <div className="invoice-side stack" style={{ gap: 22 }}>
        <div className="stack" style={{ gap: 4 }}>
          <BackLink fallback={{ href: `${base}/money-in`, label: 'Sales · Money in' }} name={r.number ?? (r.channel === 'credit' ? 'Credit used' : 'Payment')} />
          <div className="row" style={{ flexWrap: 'wrap' }}>
            <h1 className="title" style={{ fontSize: 26, lineHeight: '32px' }}>{r.number ?? (r.channel === 'credit' ? 'Credit used' : 'Payment')}</h1>
            {r.channel === 'credit' && !r.reversed ? null : r.reversed
              ? <span className="chip tone-critical"><span className="dot" aria-hidden />{r.channel === 'credit' ? 'Taken back' : 'Reversed'}</span>
              : <span className="chip tone-success"><span className="dot" aria-hidden />Received</span>}
          </div>
          <p className="muted">
            {formatDate(r.date)} · {r.client} · for <Link className="mono" href={`${base}/invoices/${r.invoice.id}`}>{r.invoice.number}</Link>
          </p>
        </div>

        {notice && (
          <div className="alert alert-success" role="status">
            <CircleCheck size={16} aria-hidden style={{ color: 'var(--success)' }} />
            <span>{notice}</span>
          </div>
        )}

        <section className="card stack" style={{ gap: 14 }}>
          <div>
            <div className="small muted">{r.channel === 'credit' ? 'From their credit' : 'Received'}</div>
            <div className="big-figure" style={r.reversed ? { textDecoration: 'line-through', color: 'var(--ink-muted)' } : undefined}>
              <span className="cur">KES</span>{kes(r.amount).replace(/KES\s/, '')}
            </div>
          </div>
          <dl className="facts">
            {r.channel !== 'credit' && <div><dt>Paid by</dt><dd>{CHANNELS[r.channel]}{r.reference ? <> · <span className="mono">{r.reference}</span></> : null}</dd></div>}
            {withheld > 0 && <div><dt>Tax the client kept</dt><dd>{kes(withheld)}, until their withholding certificate comes</dd></div>}
            {r.paystack && (r.paystack.fee !== null || r.paystack.paidOutOn) && (
              <div><dt>Through Paystack</dt><dd>
                {r.paystack.fee !== null && <>Paystack kept {kes(r.paystack.fee)}. </>}
                {r.paystack.paidOutOn ? <>Paid out to {r.paystack.paidOutTo ?? 'your account'} on {formatDate(r.paystack.paidOutOn)}.</> : 'Not paid out to you yet.'}
              </dd></div>
            )}
            <div><dt>What it did</dt><dd>{MATCH[r.match] ?? r.match}</dd></div>
            <div><dt>Recorded</dt><dd>{r.online ? 'Confirmed online by the provider' : `By ${r.recordedBy ?? 'a former member'}`}, {when(r.recordedAt)}</dd></div>
            {r.balanceAfter !== null && <div><dt>{r.invoice.number} owed after it</dt><dd className="figure">{kes(r.balanceAfter)}</dd></div>}
          </dl>
          {r.reversed && (
            <div className="soft-box receipt-banner">
              <b>{r.channel === 'credit' ? 'Taken back' : 'Reversed'}</b> {when(r.reversed.at)}{r.reversed.by ? ` by ${r.reversed.by}` : ''}{r.reversed.reason ? `: “${r.reversed.reason}”` : ''}.
              <span className="muted">{r.channel === 'credit' ? ` ${r.invoice.number} owes it again, and the client has it as credit again. Both stay on record.` : ` A reversing entry took it out of the books; both stay on record, and ${r.invoice.number} is owed again.`}</span>
            </div>
          )}
          <div className="row" style={{ flexWrap: 'wrap', gap: 8 }}>
            <Link className="btn" href={`${base}/money-in/${r.id}/print`} target="_blank" rel="noopener">
              <Printer size={16} aria-hidden /> PDF or print
            </Link>
            {r.canReverse && r.reversible.ok && (
              <button className="btn btn-ghost" onClick={() => setReversing(true)}>
                <Undo2 size={16} aria-hidden /> Reverse this payment
              </button>
            )}
            {r.takeBack && (
              <button className="btn btn-ghost" onClick={() => setTakingBack(true)}>
                <Undo2 size={16} aria-hidden /> Take this back
              </button>
            )}
            {r.canReverse && r.undo && (
              <button className="btn btn-ghost" onClick={() => setUndoing(true)}>
                <Undo2 size={16} aria-hidden /> Undo this payment
              </button>
            )}
          </div>
          {r.takeBack && <p className="small muted">No new money came in: you counted it when the client paid it.</p>}
          {r.canReverse && r.undo && <p className="small muted">Undo puts the whole payment back, with everything it was put against.</p>}
          {r.canReverse && !r.undo && !r.takeBack && !r.reversible.ok && !r.reversed && <p className="small muted">{r.reversible.why}</p>}
        </section>
      </div>

      <aside className="invoice-doc" aria-label={r.channel === 'credit' ? 'The note of the credit used' : 'The receipt as the client receives it'}>
        {company ? (
          <InvoiceDocument companyId={companyId} {...issuedAs(r, company, look)} logoUrl={logoUrl} letterhead={r.letterhead} scale="fit" doc={receiptDoc(r)} />
        ) : (
          <div className="muted">Loading…</div>
        )}
      </aside>

      {undoing && r.undo && (
        <UndoDialog
          companyId={companyId}
          arrivalId={r.undo}
          amount={r.amount}
          onClose={() => setUndoing(false)}
          onDone={(goes) => {
            setUndoing(false);
            setNotice(goes === 'to_confirm' ? 'Undone. The payment waits on the Invoices page until you say what it was for.' : goes === 'parked' ? 'Undone. The money is parked under Money in until you say what it was for.' : 'Undone. You can record the right payment now.');
            reload();
          }}
        />
      )}

      {takingBack && <TakeBackDialog companyId={companyId} use={{ receiptId: r.id, amount: r.amount, invoice: r.invoice.number, date: r.date }} onClose={() => setTakingBack(false)} onDone={(words) => { setTakingBack(false); setNotice(words); reload(); }} />}

      {reversing && (
        <ReverseDialog
          companyId={companyId}
          receipt={r}
          onClose={() => setReversing(false)}
          onReversed={(next) => {
            setData(next);
            setReversing(false);
            setNotice(`Reversed. ${next.invoice.number} is owed ${kes(next.amount + withheld)} again. You can record the right payment now.`);
          }}
        />
      )}
    </main>
  );
}

/** Ask for the reason, and say exactly what reversing does, before doing it. */
function ReverseDialog({ companyId, receipt, onClose, onReversed }: { companyId: string; receipt: ReceiptDetail; onClose: () => void; onReversed: (r: ReceiptDetail) => void }) {
  const router = useRouter();
  const ref = useRef<HTMLDialogElement>(null);
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const opened = useRef(false);
  const withheld = receipt.withheldIncomeTax + receipt.withheldVat;

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (reason.trim().length < 3) return setError('Say why this payment is being reversed, for example “amount typed wrongly”.');
    setBusy(true);
    setError(null);
    try {
      onReversed(await api<ReceiptDetail>(`/v1/companies/${companyId}/receipts/${receipt.id}/reversal`, { method: 'POST', body: { reason: reason.trim() } }));
    } catch (err) {
      const to = signInRedirect(err);
      if (to) return router.replace(to);
      setError(err instanceof ApiError ? err.message : 'Not reversed. Try again.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <dialog
      className="dialog"
      ref={(d) => {
        ref.current = d;
        if (d && !opened.current) {
          opened.current = true;
          d.showModal();
        }
      }}
      onClose={onClose}
      aria-labelledby="rv-t"
    >
      <form className="dialog-body" onSubmit={submit}>
        <h2 className="heading" id="rv-t">Reverse {kes(receipt.amount)}?</h2>
        <div className="stack" style={{ gap: 6, fontSize: 14, color: 'var(--ink-soft)' }}>
          <p>A reversing entry, dated {formatDate(receipt.date)}, takes this payment out of the books. Nothing is deleted: the payment and its reversal both stay on record.</p>
          <p>{receipt.invoice.number} will be owed {kes(receipt.amount + withheld)} again{withheld ? `, including the ${kes(withheld)} of tax the client kept` : ''}, and {receipt.reference ? <span className="mono">{receipt.reference}</span> : 'its reference'} can be recorded again.</p>
        </div>
        <ErrorNote message={error} />
        <div className="field">
          <label htmlFor="rv-reason">Why</label>
          <input id="rv-reason" className="input" value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} placeholder="Amount typed wrongly" autoFocus required />
          <span className="hint">Kept with the payment and in the audit log.</span>
        </div>
        <div className="row" style={{ justifyContent: 'flex-end' }}>
          <button type="button" className="btn" onClick={() => ref.current?.close()}>Cancel</button>
          <button className="btn btn-danger" disabled={busy}>{busy ? 'Reversing…' : 'Reverse payment'}</button>
        </div>
      </form>
    </dialog>
  );
}
