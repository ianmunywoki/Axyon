'use client';

import { CircleCheck, Copy, FileMinus, Printer, Send, Wallet } from 'lucide-react';
import Link from 'next/link';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useRef, useState } from 'react';
import { CreditNoteDialog } from '@/components/CreditNoteDialog';
import { DocTimeline } from '@/components/DocTimeline';
import { ErrorNote } from '@/components/ErrorNote';
import { ShareDialog } from '@/components/ShareDialog';
import { InvoiceDocument } from '@/components/InvoiceDocument';
import { useCompany } from '@/components/Shell';
import { StatusChip } from '@/components/StatusChip';
import { api, ApiError, signInRedirect, type InvoiceDetail } from '@/lib/api';
import { CHANNELS, MATCH, REVENUE_ACCOUNTS, VAT_OPTIONS } from '@/lib/labels';
import { formatDate, formatMoney, parseMoney, todayIso } from '@/lib/money';
import { useApi } from '@/lib/useApi';
import { issuedAs } from '@/lib/issued';
import { useDocAssets } from '@/lib/useDocAssets';

const vatLabel = (v: string) => VAT_OPTIONS.find((o) => o.value === v)?.label ?? v;
const accountLabel = (a: string) => REVENUE_ACCOUNTS.find((o) => o.value === a)?.label ?? a;

export default function InvoicePage() {
  return (
    <Suspense fallback={<main className="page muted">Loading…</main>}>
      <Invoice />
    </Suspense>
  );
}

function Invoice() {
  const { companyId, invoiceId } = useParams<{ companyId: string; invoiceId: string }>();
  const params = useSearchParams();
  const { look, logoUrl, can, companyName } = useCompany();
  const { company } = useDocAssets(companyId);
  const { data: inv, error, setData, reload } = useApi<InvoiceDetail>(`/v1/companies/${companyId}/invoices/${invoiceId}`);
  // "Send reminder" from the Invoices page lands here with ?send=1 and opens the send dialog.
  const [sharing, setSharing] = useState(() => params.get('send') === '1' && can('invoices:create'));
  const [crediting, setCrediting] = useState(false);
  const [notice, setNotice] = useState<string | null>(params.get('issued') ? 'Invoice issued and posted to your books.' : null);
  const dialog = useRef<HTMLDialogElement>(null);
  const base = `/c/${companyId}`;

  if (error) return <main className="page"><ErrorNote message={error} /></main>;
  if (!inv) return <main className="page muted" aria-busy>Loading…</main>;
  const open = inv.status === 'issued' || inv.status === 'part_paid';
  const late = open && inv.dueDate < todayIso();
  const paid = inv.gross - inv.credited - inv.outstanding;
  const c = inv.clientDetails;

  return (
    <main className="invoice-view">
      <div className="invoice-side stack" style={{ gap: 22 }}>
        <div className="stack" style={{ gap: 4 }}>
          <Link href={`${base}/invoices`} className="small">← Sales · Invoices</Link>
          <div className="row" style={{ flexWrap: 'wrap' }}>
            <h1 className="title" style={{ fontSize: 26, lineHeight: '32px' }}>{inv.number}</h1>
            <StatusChip status={inv.status} />
            {late && <span className="chip tone-critical"><span className="dot" aria-hidden />Overdue</span>}
          </div>
          <p className="muted">
            Issued {formatDate(inv.issueDate)} · due {formatDate(inv.dueDate)}{inv.poNumber ? ` · PO ${inv.poNumber}` : ''}
            {inv.quote && <> · from quote <Link className="mono" href={`${base}/quotes/${inv.quote.id}`}>{inv.quote.number}</Link></>}
          </p>
        </div>

        {notice && (
          <div className="alert alert-success" role="status">
            <CircleCheck size={16} aria-hidden style={{ color: 'var(--success)' }} />
            <span>{notice}</span>
          </div>
        )}

        <section className="card stack" style={{ gap: 14 }}>
          <div className="row" style={{ gap: 28, flexWrap: 'wrap', alignItems: 'flex-end' }}>
            <div>
              <div className="small muted">Total</div>
              <div className="big-figure"><span className="cur">KES</span>{formatMoney(inv.gross).replace('KES ', '')}</div>
            </div>
            <div>
              <div className="small muted">Still owed</div>
              <div className="big-figure" style={{ color: inv.outstanding > 0 && late ? 'var(--critical)' : inv.outstanding === 0 ? 'var(--success)' : 'var(--ink)' }}>
                <span className="cur">KES</span>{formatMoney(inv.outstanding).replace('KES ', '')}
              </div>
            </div>
          </div>
          {inv.gross > 0 && (
            <div className="paid-bar" role="img" aria-label={`${Math.round((paid / inv.gross) * 100)}% paid${inv.credited ? `, ${Math.round((inv.credited / inv.gross) * 100)}% credited` : ''}`}>
              <span style={{ width: `${(paid / inv.gross) * 100}%` }} />
              {inv.credited > 0 && <span className="credited" style={{ width: `${(inv.credited / inv.gross) * 100}%` }} />}
            </div>
          )}
          {inv.expected && inv.expected.receive < inv.gross && open && inv.credited === 0 && (
            <p className="small muted">
              Expect <b className="figure" style={{ color: 'var(--ink)' }}>{formatMoney(inv.expected.receive)}</b> in your account: the client withholds{' '}
              {[inv.expected.incomeTax && `${formatMoney(inv.expected.incomeTax)} income tax`, inv.expected.vat && `${formatMoney(inv.expected.vat)} VAT`].filter(Boolean).join(' and ')}.
            </p>
          )}
          {inv.imported && (
            <p className="small muted">Brought in from your earlier records: what the client still owed then. It is paid like any invoice, but it is not counted as a sale in Axyon.</p>
          )}
          <div className="row" style={{ flexWrap: 'wrap', gap: 8 }}>
            {open && inv.receipts !== undefined && can('payments:create') && (
              <button className="btn btn-primary" onClick={() => dialog.current?.showModal()}>
                <Wallet size={18} aria-hidden /> Record payment
              </button>
            )}
            {can('invoices:create') && inv.status !== 'void' && (
              <button className={`btn ${open && !(inv.receipts !== undefined && can('payments:create')) ? 'btn-primary' : ''}`} onClick={() => setSharing(true)}>
                <Send size={16} aria-hidden /> Send to client
              </button>
            )}
            <Link className="btn" href={`${base}/invoices/${inv.id}/print`} target="_blank" rel="noopener">
              <Printer size={16} aria-hidden /> PDF or print
            </Link>
            {can('invoices:create') && !inv.imported && (
              <Link className="btn btn-ghost" href={`${base}/invoices/new?from=${inv.id}`}>
                <Copy size={16} aria-hidden /> Duplicate
              </Link>
            )}
            {open && can('invoices:edit') && (
              <button className="btn btn-ghost" onClick={() => setCrediting(true)}>
                <FileMinus size={16} aria-hidden /> Credit note
              </button>
            )}
          </div>
        </section>

        {c && (
          <section className="stack" style={{ gap: 8 }}>
            <h2 className="heading">Client</h2>
            <Link href={`${base}/clients/${c.id}`} className="client-card client-link">
              <div className="client-avatar" aria-hidden>{c.name.slice(0, 2).toUpperCase()}</div>
              <div style={{ minWidth: 0 }}>
                <div style={{ fontWeight: 600, color: 'var(--ink)' }}>{c.name} <span className="code">· {c.code}</span></div>
                <div className="small muted">{c.kraPin ? `KRA PIN ${c.kraPin}` : `Tax no. ${c.taxId}`}{c.email ? ` · ${c.email}` : ''}</div>
              </div>
            </Link>
          </section>
        )}

        {inv.receipts !== undefined && (
          <section className="stack" style={{ gap: 8 }}>
            <h2 className="heading">Payments</h2>
            {inv.receipts.length === 0 ? (
              <p className="muted">No payments recorded yet.</p>
            ) : (
              <ol className="timeline">
                {inv.receipts.map((r) => (
                  <li key={r.id}>
                    <span className="timeline-dot" aria-hidden />
                    <div>
                      <div><b className="figure">{formatMoney(r.amount)}</b> by {CHANNELS[r.channel]} <span className="muted">· {formatDate(r.date)}</span></div>
                      <div className="small muted">
                        {r.reference ? <span className="mono">{r.reference}</span> : 'No reference'}
                        {r.withheldIncomeTax + r.withheldVat > 0 && ` · ${formatMoney(r.withheldIncomeTax + r.withheldVat)} tax withheld`}
                      </div>
                    </div>
                  </li>
                ))}
              </ol>
            )}
          </section>
        )}

        {inv.creditNotes.length > 0 && (
          <section className="stack" style={{ gap: 8 }}>
            <h2 className="heading">Credit notes</h2>
            {inv.creditNotes.map((n) => (
              <Link key={n.id} href={`${base}/credit-notes/${n.id}`} className="client-card client-link">
                <div className="client-avatar" aria-hidden style={{ background: 'var(--critical-soft)', color: 'var(--critical)' }}><FileMinus size={16} /></div>
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div style={{ fontWeight: 600, color: 'var(--ink)' }}><span className="mono">{n.number}</span> · <span className="figure">−{formatMoney(n.gross)}</span></div>
                  <div className="small muted">{formatDate(n.date)} · {n.reason}</div>
                </div>
              </Link>
            ))}
          </section>
        )}

        <section className="stack" style={{ gap: 10 }}>
          <h2 className="heading">Activity</h2>
          <DocTimeline events={inv.timeline} base={base} kind="invoice" />
        </section>

        <details className="booking">
          <summary>How it was booked</summary>
          <div className="table-wrap" style={{ marginTop: 10 }}>
            <table className="table">
              <thead><tr><th>Line</th><th>Revenue type</th><th>Division</th><th>VAT</th><th className="num">Amount</th></tr></thead>
              <tbody>
                {inv.lines.map((l, i) => (
                  <tr key={i}>
                    <td style={{ maxWidth: 220 }}>{l.description.split('\n')[0]}</td>
                    <td>{accountLabel(l.revenueAccount)}</td>
                    <td>{l.dimensions?.division ?? <span className="muted">–</span>}</td>
                    <td>{vatLabel(l.vat)}</td>
                    <td className="num figure">{formatMoney(l.net)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      </div>

      <aside className="invoice-doc" aria-label="The invoice as the client receives it">
        {company ? (
          <InvoiceDocument
            companyId={companyId}
            {...issuedAs(inv, company, look)}
            logoUrl={logoUrl}
            letterhead={inv.letterhead}
            scale="fit"
            doc={{
              number: inv.number, issueDate: inv.issueDate, dueDate: inv.dueDate, termsDays: inv.termsDays, poNumber: inv.poNumber,
              client: c, lines: inv.lines, net: inv.net, vat: inv.vat, gross: inv.gross, paid, credited: inv.credited, notes: inv.notes, status: inv.status,
            }}
          />
        ) : (
          <div className="muted">Loading…</div>
        )}
      </aside>

      <ShareDialog
        open={sharing}
        onClose={() => setSharing(false)}
        onChanged={reload}
        companyId={companyId}
        companyName={inv.issuer?.tradingName || inv.issuer?.legalName || companyName}
        kind="invoice"
        docId={inv.id}
        number={inv.number}
        client={{ id: c?.id, name: inv.client, email: c?.email, contactName: c?.contactName }}
        amount={inv.outstanding > 0 ? inv.outstanding : inv.gross}
        date={inv.dueDate}
      />
      {crediting && (
        <CreditNoteDialog
          open={crediting}
          onClose={() => setCrediting(false)}
          companyId={companyId}
          invoice={inv}
          onIssued={(note) => {
            setCrediting(false);
            setNotice(`Credit note ${note.number} issued for ${formatMoney(note.gross)} and posted to your books.`);
            reload();
          }}
        />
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
