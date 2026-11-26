'use client';

import { CircleCheck, Wallet } from 'lucide-react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useRef, useState } from 'react';
import { ErrorNote } from '@/components/ErrorNote';
import { StatusChip } from '@/components/StatusChip';
import { api, ApiError, signInRedirect, type InvoiceDetail } from '@/lib/api';
import { CHANNELS, MATCH, REVENUE_ACCOUNTS, VAT_OPTIONS } from '@/lib/labels';
import { formatDate, formatMoney, parseMoney, todayIso } from '@/lib/money';
import { useApi } from '@/lib/useApi';

const vatLabel = (v: string) => VAT_OPTIONS.find((o) => o.value === v)?.label ?? v;
const accountLabel = (a: string) => REVENUE_ACCOUNTS.find((o) => o.value === a)?.label ?? a;

export default function InvoicePage() {
  const { companyId, invoiceId } = useParams<{ companyId: string; invoiceId: string }>();
  const { data: inv, error, setData } = useApi<InvoiceDetail>(`/v1/companies/${companyId}/invoices/${invoiceId}`);
  const [notice, setNotice] = useState<string | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);

  if (error) return <main className="page"><ErrorNote message={error} /></main>;
  if (!inv) return <main className="page muted" aria-busy>Loading…</main>;
  const open = inv.status === 'issued' || inv.status === 'part_paid';
  const late = open && inv.dueDate < todayIso();

  return (
    <main className="page">
      <div className="stack" style={{ gap: 'var(--space-1)' }}>
        <Link href={`/c/${companyId}/invoices`} className="small">← Invoices</Link>
        <div className="row-between">
          <div className="row">
            <h1 className="title mono" style={{ fontSize: 24, lineHeight: '32px' }}>{inv.number}</h1>
            <StatusChip status={inv.status} />
            {late && <span className="chip tone-critical"><span className="dot" aria-hidden />Overdue</span>}
          </div>
          {open && inv.receipts !== undefined && (
            <button className="btn btn-primary" onClick={() => dialog.current?.showModal()}>
              <Wallet size={20} aria-hidden /> Record payment
            </button>
          )}
        </div>
        <p className="muted">{inv.client} · issued {formatDate(inv.issueDate)} · due {formatDate(inv.dueDate)}</p>
      </div>

      {notice && (
        <div className="alert alert-success" role="status">
          <CircleCheck size={16} aria-hidden style={{ color: 'var(--success)' }} />
          <span>{notice}</span>
        </div>
      )}

      <section className="card row" style={{ gap: 32, flexWrap: 'wrap', alignItems: 'flex-end' }}>
        <div>
          <div className="small muted">Total</div>
          <div className="big-figure"><span className="cur">KES</span>{formatMoney(inv.gross).replace('KES ', '')}</div>
        </div>
        <div>
          <div className="small muted">Still owed</div>
          <div className="big-figure" style={{ color: inv.outstanding > 0 && late ? 'var(--critical)' : inv.outstanding === 0 ? 'var(--success)' : 'var(--ink)' }}><span className="cur">KES</span>{formatMoney(inv.outstanding).replace('KES ', '')}</div>
        </div>
        <p className="muted" style={{ flex: '1 1 240px', textAlign: 'right' }}>Includes <span className="figure">{formatMoney(inv.vat)}</span> VAT on <span className="figure">{formatMoney(inv.net)}</span>.</p>
      </section>

      <section className="stack">
        <h2 className="heading">Lines</h2>
        <div className="table-wrap">
          <table className="table">
            <thead><tr><th>Description</th><th>Revenue type</th><th>Division</th><th>VAT</th><th className="num">Amount</th></tr></thead>
            <tbody>
              {inv.lines.map((l, i) => (
                <tr key={i}>
                  <td>{l.description}</td>
                  <td>{accountLabel(l.revenueAccount)}</td>
                  <td>{l.dimensions?.division ?? <span className="muted">–</span>}</td>
                  <td>{vatLabel(l.vat)}</td>
                  <td className="num figure">{formatMoney(l.net)}</td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr><td colSpan={4}>Subtotal</td><td className="num figure">{formatMoney(inv.net)}</td></tr>
              <tr><td colSpan={4} style={{ fontWeight: 400 }}>VAT</td><td className="num figure" style={{ fontWeight: 400 }}>{formatMoney(inv.vat)}</td></tr>
              <tr><td colSpan={4}>Total</td><td className="num figure">{formatMoney(inv.gross)}</td></tr>
            </tfoot>
          </table>
        </div>
      </section>

      {inv.receipts !== undefined && (
        <section className="stack">
          <h2 className="heading">Payments</h2>
          {inv.receipts.length === 0 ? (
            <p className="muted">No payments recorded yet.</p>
          ) : (
            <div className="table-wrap">
              <table className="table">
                <thead><tr><th>Date</th><th>Channel</th><th>Reference</th><th className="num">Received</th><th className="num">Tax withheld</th></tr></thead>
                <tbody>
                  {inv.receipts.map((r) => (
                    <tr key={r.id}>
                      <td>{formatDate(r.date)}</td>
                      <td>{CHANNELS[r.channel]}</td>
                      <td className="mono">{r.reference ?? <span className="muted">–</span>}</td>
                      <td className="num figure">{formatMoney(r.amount)}</td>
                      <td className="num figure">{r.withheldIncomeTax + r.withheldVat ? formatMoney(r.withheldIncomeTax + r.withheldVat) : <span className="muted">–</span>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      <PaymentDialog
        ref={dialog}
        companyId={companyId}
        invoice={inv}
        onRecorded={(updated, message) => {
          setData(updated);
          setNotice(message);
          dialog.current?.close();
        }}
      />
    </main>
  );
}

function PaymentDialog({ ref, companyId, invoice, onRecorded }: {
  ref: React.Ref<HTMLDialogElement>;
  companyId: string;
  invoice: InvoiceDetail;
  onRecorded: (inv: InvoiceDetail, message: string) => void;
}) {
  const router = useRouter();
  const [channel, setChannel] = useState<'mpesa' | 'bank' | 'paystack'>('mpesa');
  const [amount, setAmount] = useState('');
  const [date, setDate] = useState(todayIso());
  const [reference, setReference] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    const cents = parseMoney(amount);
    if (cents === null) return setError('Enter the amount received, for example 111,000.');
    setBusy(true);
    setError(null);
    try {
      const r = await api<{ match: string; withheldIncomeTax: number; withheldVat: number; invoice: InvoiceDetail }>(
        `/v1/companies/${companyId}/invoices/${invoice.id}/receipts`,
        { method: 'POST', body: { date, channel, amount: cents, ...(reference.trim() ? { reference: reference.trim() } : {}) } },
      );
      const withheld = r.withheldIncomeTax + r.withheldVat;
      onRecorded(r.invoice, `${formatMoney(cents)} recorded. ${MATCH[r.match] ?? ''}${withheld ? ` Tax withheld: ${formatMoney(withheld)}.` : ''}`);
      setAmount('');
      setReference('');
    } catch (err) {
      const to = signInRedirect(err);
      if (to) return router.replace(to);
      setError(err instanceof ApiError ? err.message : 'The payment could not be recorded.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <dialog className="dialog" ref={ref} aria-labelledby="pay-title">
      <form className="dialog-body" onSubmit={onSubmit}>
        <div className="stack" style={{ gap: 'var(--space-1)' }}>
          <h2 className="heading" id="pay-title">Record payment for {invoice.number}</h2>
          <p className="muted">
            Still owed: <span className="figure">{formatMoney(invoice.outstanding)}</span>. If the client deducted withholding tax, enter what
            actually arrived. Axyon recognises the 5% and 2% deductions.
          </p>
        </div>
        <ErrorNote message={error} />
        <div className="field">
          <label htmlFor="channel">Paid by</label>
          <select id="channel" className="select" value={channel} onChange={(e) => setChannel(e.target.value as typeof channel)}>
            {Object.entries(CHANNELS).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
          </select>
        </div>
        <div className="grid-2">
          <div className="field">
            <label htmlFor="amount">Amount received (KES)</label>
            <input id="amount" className="input mono num" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} required placeholder="0.00" />
          </div>
          <div className="field">
            <label htmlFor="date">Date received</label>
            <input id="date" type="date" className="input" value={date} min={invoice.issueDate} onChange={(e) => setDate(e.target.value)} required />
          </div>
        </div>
        <div className="field">
          <label htmlFor="reference">{channel === 'mpesa' ? 'M-Pesa code' : 'Reference'} <span className="muted">(recommended)</span></label>
          <input id="reference" className="input mono" value={reference} onChange={(e) => setReference(e.target.value.toUpperCase())} maxLength={100}
            placeholder={channel === 'mpesa' ? 'SKL1234XYZ' : ''} />
          <span className="hint">A reference can be recorded only once, so the same payment is never counted twice.</span>
        </div>
        <div className="row" style={{ justifyContent: 'flex-end' }}>
          <button type="button" className="btn" onClick={(e) => (e.currentTarget.closest('dialog') as HTMLDialogElement).close()}>Cancel</button>
          <button className="btn btn-primary" disabled={busy}>{busy ? 'Recording…' : 'Record payment'}</button>
        </div>
      </form>
    </dialog>
  );
}
