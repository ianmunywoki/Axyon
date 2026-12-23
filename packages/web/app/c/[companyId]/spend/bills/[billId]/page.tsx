'use client';

import { AlertTriangle, BadgeCheck, CircleCheck, Wallet, X } from 'lucide-react';
import Link from 'next/link';
import { useParams, useSearchParams } from 'next/navigation';
import { Suspense, useEffect, useRef, useState } from 'react';
import { BackLink } from '@/components/Connected';
import { ErrorNote } from '@/components/ErrorNote';
import { RecordFiles } from '@/components/RecordFiles';
import { useCompany } from '@/components/Shell';
import { withholdingTaxDueDate } from '@axyon/ledger';
import { api, ApiError, type BillDetail } from '@/lib/api';
import { whtLabel } from '@/lib/labels';
import { formatDate, formatMoney, todayIso } from '@/lib/money';
import { useApi } from '@/lib/useApi';
import { PageSkeleton } from '@/components/Skeleton';

export default function BillPage() {
  return (
    <Suspense fallback={<PageSkeleton />}>
      <BillView />
    </Suspense>
  );
}

function BillView() {
  const { companyId, billId } = useParams<{ companyId: string; billId: string }>();
  const params = useSearchParams();
  const { can } = useCompany();
  const { data: b, error, setData } = useApi<BillDetail>(`/v1/companies/${companyId}/bills/${billId}`);
  const [paying, setPaying] = useState(false);
  const [matchNote, setMatchNote] = useState('');
  const [matchError, setMatchError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(params.get('recorded') ? 'Bill recorded and posted to your books.' : null);
  const base = `/c/${companyId}/spend`;

  if (error) return <main className="page"><ErrorNote message={error} /></main>;
  if (!b) return <PageSkeleton />;

  return (
    <main className="page page-narrow">
      <div className="stack" style={{ gap: 4 }}>
        <BackLink fallback={{ href: base, label: 'Bills' }} name={b.number} />
        <div className="row" style={{ flexWrap: 'wrap' }}>
          <h1 className="title" style={{ fontSize: 28 }}>{b.supplier}</h1>
          {b.status === 'paid' ? <span className="chip tone-success"><span className="dot" />Paid</span> : b.overdue ? <span className="chip tone-critical"><span className="dot" />Overdue</span> : <span className="chip"><span className="dot" />To pay</span>}
        </div>
        <p className="muted"><span className="mono">{b.number}</span>{b.supplierReference ? <> · their invoice <span className="mono">{b.supplierReference}</span></> : null} · dated {formatDate(b.billDate)} · due {formatDate(b.dueDate)}</p>
      </div>
      {b.purchaseOrder && (
        <p className="small muted">
          Against purchase order <Link href={`/c/${companyId}/spend/orders/${b.purchaseOrder.id}`}>{b.purchaseOrder.number}</Link>
          {b.matchStatus === 'matched' && ': it matches what was ordered and received.'}
          {b.matchStatus === 'approved' && <>: it differs from the order, approved by {b.matchApprovedBy}{b.matchSoleSigner ? ' alone, as the only person who could' : ''}{b.matchNote ? ` (${b.matchNote})` : ''}.</>}
        </p>
      )}
      {b.matchStatus === 'needs_approval' && (
        <div className="alert alert-warning" role="note">
          <AlertTriangle size={16} aria-hidden />
          <div className="stack" style={{ gap: 6 }}>
            <b>This bill doesn’t match its purchase order, so it waits for approval before it can be paid.</b>
            {(b.matchFlags ?? []).map((f, n) => <span key={n}>{f.message}</span>)}
            {b.canApproveMatch ? (
              <form className="row" style={{ flexWrap: 'wrap' }} onSubmit={async (e) => {
                e.preventDefault();
                try {
                  await api(`/v1/companies/${companyId}/bills/${billId}/match-approval`, { method: 'POST', body: { note: matchNote.trim() || null } });
                  setData(await api<BillDetail>(`/v1/companies/${companyId}/bills/${billId}`));
                  setNotice('Approved. The bill can now be paid.');
                } catch (err) {
                  setNotice(null);
                  setMatchError(err instanceof ApiError ? err.message : 'That could not be approved.');
                }
              }}>
                {b.matchApprovalAlone && <span style={{ flexBasis: '100%' }}>You recorded this bill, and nobody else in the company can approve it. You can approve it alone: say why, and it is kept as approved by one person.</span>}
                <input className="input" style={{ flex: 1, minWidth: 220 }} aria-label="Why it is approved" placeholder={b.matchApprovalAlone ? 'Why it is right to pay' : 'Why it is fine to pay (optional)'} required={b.matchApprovalAlone} minLength={b.matchApprovalAlone ? 3 : undefined} maxLength={300} value={matchNote} onChange={(e) => setMatchNote(e.target.value)} />
                <button className="btn btn-primary">{b.matchApprovalAlone ? 'Approve alone for payment' : 'Approve for payment'}</button>
              </form>
            ) : <span className="muted">{b.recordedByYou ? 'You recorded this bill, so someone else must approve it.' : 'Someone allowed to approve purchase orders can approve it.'}</span>}
            {matchError && <span style={{ color: 'var(--critical)' }}>{matchError}</span>}
          </div>
        </div>
      )}
      {notice && <div className="alert alert-success" role="status"><CircleCheck size={16} aria-hidden style={{ color: 'var(--success)' }} /><span>{notice}</span></div>}
      {b.flags.filter((f) => f.code !== 'INPUT_VAT_NOT_CLAIMED').map((f) => (
        <div key={f.code} className="alert alert-warning" role="note"><AlertTriangle size={16} aria-hidden /><span>{f.message}</span></div>
      ))}

      <div className="bill-layout">
        <section className="card" style={{ padding: '8px 22px 14px' }}>
          <table className="table table-plain">
            <thead><tr><th>What it was for</th><th>Account</th><th className="num">Before VAT</th></tr></thead>
            <tbody>
              {b.lines.map((l, i) => (
                <tr key={i}>
                  <td>
                    {l.description}{l.dimensions.division && <span className="small muted" style={{ display: 'block' }}>{l.dimensions.division}</span>}
                    {/* Something bought to keep: put it in the asset register, once. The page says so if it is too small or already there. */}
                    {can('assets:create') && <Link className="small no-print" style={{ display: 'block' }} href={`/c/${companyId}/assets/new?bill=${b.id}&line=${i + 1}`}>Make this an asset</Link>}
                  </td>
                  <td className="small"><span className="mono muted">{l.expenseAccount}</span> {l.accountName}</td>
                  <td className="num figure">{formatMoney(l.net)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="soft-box small" style={{ marginTop: 14, display: 'grid', gap: 4 }}>
            <span>{b.supplierDetails.kraPin ? <>KRA PIN <span className="mono">{b.supplierDetails.kraPin}</span></> : 'No supplier KRA PIN'} · {whtLabel(b.whtCategory)}</span>
            <span>{b.etimsInvoiceNumber ? <>eTIMS invoice <span className="mono">{b.etimsInvoiceNumber}</span></> : b.etimsExclusion ? `No eTIMS invoice: ${b.etimsExclusion}` : 'No eTIMS invoice'}</span>
            {b.notes && <span className="muted">{b.notes}</span>}
          </div>
        </section>

        <aside className="bill-summary card">
          <div className="small muted">Bill total</div>
          <div className="big-figure"><span className="cur">KES</span>{formatMoney(b.gross).replace('KES ', '')}</div>
          <dl className="bill-dl">
            <div><dt>Before VAT</dt><dd className="figure">{formatMoney(b.net)}</dd></div>
            <div><dt>VAT</dt><dd className="figure">{formatMoney(b.vat)}</dd></div>
            {b.vat > 0 && <div className="bill-claim">{b.vatClaimed ? <><BadgeCheck size={14} aria-hidden /> VAT claimed on your return</> : <><AlertTriangle size={14} aria-hidden /> VAT kept in the cost</>}</div>}
            {b.wht > 0 && <div><dt>Withholding tax for KRA</dt><dd className="figure">−{formatMoney(b.wht)}</dd></div>}
            <div className="bill-pay"><dt>{b.status === 'paid' ? 'Paid to the supplier' : 'To pay the supplier'}</dt><dd className="figure">{formatMoney(b.toPay)}</dd></div>
          </dl>
          {b.payment ? (
            <div className="stamp">
              <Wallet size={16} aria-hidden />
              <span>Paid {formatDate(b.payment.date)} by {b.payment.channel === 'mpesa' ? 'M-Pesa' : 'bank'}{b.payment.reference ? <> · <span className="mono">{b.payment.reference}</span></> : null}<span className="muted"> · recorded by {b.payment.by}</span></span>
            </div>
          ) : b.matchStatus === 'needs_approval' ? (
            <p className="small muted">It can be paid once the difference from its purchase order is approved.</p>
          ) : b.canPay ? (
            <button className="btn btn-primary btn-block" onClick={() => setPaying(true)}><Wallet size={16} aria-hidden /> Record payment</button>
          ) : can('bills:approve') && b.recordedByYou ? (
            <p className="small muted">You recorded this bill, so someone else records paying it.</p>
          ) : (
            <p className="small muted">Paying bills needs payment approval rights. Ask the owner.</p>
          )}
        </aside>
      </div>

      <RecordFiles companyId={companyId} on="bill" id={b.id} />

      {paying && <PayDialog bill={b} companyId={companyId} onClose={() => setPaying(false)} onPaid={(nb) => { setPaying(false); setData(nb); setNotice(`Payment recorded.${nb.wht ? ` ${formatMoney(nb.wht)} withholding tax is now owed to KRA, ${whtWhen(nb.payment?.date)}; issue the supplier a certificate on iTax.` : ''}`); }} />}
    </main>
  );
}

function PayDialog({ bill, companyId, onClose, onPaid }: { bill: BillDetail; companyId: string; onClose: () => void; onPaid: (b: BillDetail) => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [date, setDate] = useState(todayIso());
  const [channel, setChannel] = useState<'bank' | 'mpesa'>('bank');
  const [reference, setReference] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => ref.current?.showModal(), []);
  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      onPaid(await api<BillDetail>(`/v1/companies/${companyId}/bills/${bill.id}/payment`, { method: 'POST', body: { date, channel, reference: reference.trim() || null } }));
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'The payment could not be recorded.');
      setBusy(false);
    }
  }
  return (
    <dialog className="dialog" ref={ref} onClose={onClose} aria-labelledby="pay-t">
      <form className="dialog-body" onSubmit={submit}>
        <div className="row-between"><h2 className="heading" id="pay-t">Record paying {bill.supplier}</h2><button type="button" className="btn btn-ghost btn-icon" aria-label="Close" onClick={onClose}><X size={18} /></button></div>
        <p className="small muted">Record a payment you have already made from the bank or M-Pesa. Axyon doesn’t move money.</p>
        <ErrorNote message={error} />
        <div className="soft-box" style={{ fontSize: 13 }}>
          Supplier receives <b className="figure">{formatMoney(bill.toPay)}</b>{bill.wht > 0 && <> · <b className="figure">{formatMoney(bill.wht)}</b> withholding tax kept back for KRA</>}
        </div>
        <div className="segmented" role="group" aria-label="Paid from">
          <button type="button" aria-pressed={channel === 'bank'} onClick={() => setChannel('bank')}>Bank</button>
          <button type="button" aria-pressed={channel === 'mpesa'} onClick={() => setChannel('mpesa')}>M-Pesa</button>
        </div>
        <div className="grid-2">
          <label className="field"><span className="label">Date paid</span><input className="input" type="date" value={date} min={bill.billDate} max={todayIso()} onChange={(e) => setDate(e.target.value)} required /></label>
          <label className="field"><span className="label">{channel === 'mpesa' ? 'M-Pesa code' : 'Bank reference'}</span><input className="input mono" value={reference} onChange={(e) => setReference(e.target.value.toUpperCase())} maxLength={80} /></label>
        </div>
        <div className="row" style={{ justifyContent: 'flex-end' }}>
          <button type="button" className="btn" onClick={onClose}>Cancel</button>
          <button className="btn btn-primary" disabled={busy}>{busy ? 'Recording…' : `Record ${formatMoney(bill.toPay)} paid`}</button>
        </div>
      </form>
    </dialog>
  );
}

/** When the withholding tax on a payment is due to KRA, said as past when the payment was entered late. */
function whtWhen(paymentDate: string | undefined): string {
  if (!paymentDate) return 'due five working days after the payment';
  const due = withholdingTaxDueDate(paymentDate);
  return due < todayIso() ? `which was due by ${formatDate(due)}: pay it now` : `due by ${formatDate(due)}`;
}
