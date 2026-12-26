'use client';

import { CircleCheck, Copy, FileMinus, Printer, Repeat, Send, Wallet } from 'lucide-react';
import Link from 'next/link';
import { useParams, useSearchParams } from 'next/navigation';
import { Suspense, useState } from 'react';
import { BackLink } from '@/components/Connected';
import { CreditNoteDialog } from '@/components/CreditNoteDialog';
import { DocTimeline } from '@/components/DocTimeline';
import { ErrorNote } from '@/components/ErrorNote';
import { EtimsCard } from '@/components/EtimsCard';
import { ShareDialog } from '@/components/ShareDialog';
import { InvoiceDocument } from '@/components/InvoiceDocument';
import { PaymentSheet, sheetInvoiceFrom, usePaystackOn } from '@/components/PaymentSheet';
import { RecordFiles } from '@/components/RecordFiles';
import { useCompany } from '@/components/Shell';
import { StatusChip } from '@/components/StatusChip';
import { type InvoiceDetail } from '@/lib/api';
import { onPaper, own, rateWords } from '@/lib/dollars';
import { docEtims } from '@/lib/etims';
import { CHANNELS, MATCH, REVENUE_ACCOUNTS, VAT_OPTIONS } from '@/lib/labels';
import { formatDate, formatMoney, moneyDigits, todayIso } from '@/lib/money';
import { useApi } from '@/lib/useApi';
import { issuedAs } from '@/lib/issued';
import { useDocAssets } from '@/lib/useDocAssets';
import { PageSkeleton } from '@/components/Skeleton';

const vatLabel = (v: string) => VAT_OPTIONS.find((o) => o.value === v)?.label ?? v;
const accountLabel = (a: string) => REVENUE_ACCOUNTS.find((o) => o.value === a)?.label ?? a;

export default function InvoicePage() {
  return (
    <Suspense fallback={<PageSkeleton />}>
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
  const [paying, setPaying] = useState(false);
  const paystack = usePaystackOn(companyId, can('payments:create'));
  const base = `/c/${companyId}`;

  if (error) return <main className="page"><ErrorNote message={error} /></main>;
  if (!inv) return <PageSkeleton />;
  const open = inv.status === 'issued' || inv.status === 'part_paid';
  const late = open && inv.dueDate < todayIso();
  const paid = inv.gross - inv.credited - inv.outstanding;
  const c = inv.clientDetails;

  return (
    <main className="invoice-view">
      <div className="invoice-side stack" style={{ gap: 22 }}>
        <div className="stack" style={{ gap: 4 }}>
          <BackLink fallback={{ href: `${base}/invoices`, label: 'Sales · Invoices' }} name={inv.number} />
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
              <div className="big-figure"><span className="cur">{inv.currency ?? 'KES'}</span>{moneyDigits(inv.foreign?.gross ?? inv.gross)}</div>
              {inv.foreign && <span className="fx-beside figure">{formatMoney(inv.gross)}</span>}
            </div>
            <div>
              <div className="small muted">Still owed</div>
              <div className="big-figure" style={{ color: inv.outstanding > 0 && late ? 'var(--critical)' : inv.outstanding === 0 ? 'var(--success)' : 'var(--ink)' }}>
                <span className="cur">{inv.currency ?? 'KES'}</span>{moneyDigits(inv.foreign?.owed ?? inv.outstanding)}
              </div>
              {inv.foreign && <span className="fx-beside figure">{formatMoney(inv.outstanding)}</span>}
            </div>
          </div>
          {inv.gross > 0 && (
            <div className="paid-bar" role="img" aria-label={`${Math.round((paid / inv.gross) * 100)}% paid${inv.credited ? `, ${Math.round((inv.credited / inv.gross) * 100)}% credited` : ''}`}>
              <span style={{ width: `${(paid / inv.gross) * 100}%` }} />
              {inv.credited > 0 && <span className="credited" style={{ width: `${(inv.credited / inv.gross) * 100}%` }} />}
            </div>
          )}
          {inv.foreign?.rate && (
            <p className="small muted">
              Booked at {rateWords(inv.foreign.rate)} shillings to the dollar, the {inv.foreign.rateSource === 'cbk' ? 'Central Bank' : 'company’s'} rate for {formatDate(inv.foreign.rateDate!)}. It keeps that rate for good.
              {inv.foreign.rateSince && <> That day’s rate has been corrected since, to {rateWords(inv.foreign.rateSince)}: if it matters, credit this invoice and issue it again.</>}
            </p>
          )}
          {inv.foreign && open && <p className="small muted">A payment for a dollar invoice can’t be recorded in Axyon yet.</p>}
          {inv.foreign && inv.expected && inv.expected.incomeTax + inv.expected.vat > 0 && open && inv.credited === 0 && (
            <p className="small muted">The client withholds tax: about {formatMoney(inv.expected.incomeTax + inv.expected.vat)} at this rate. How it is worked out on a dollar invoice is for your accountant to confirm.</p>
          )}
          {!inv.foreign && inv.expected && inv.expected.receive < inv.gross && open && inv.credited === 0 && (
            <p className="small muted">
              Expect <b className="figure" style={{ color: 'var(--ink)' }}>{formatMoney(inv.expected.receive)}</b> in your account: the client withholds{' '}
              {[inv.expected.incomeTax && `${formatMoney(inv.expected.incomeTax)} income tax`, inv.expected.vat && `${formatMoney(inv.expected.vat)} VAT`].filter(Boolean).join(' and ')}.
            </p>
          )}
          {inv.imported && (
            <p className="small muted">Brought in from your earlier records: what the client still owed then. It is paid like any invoice, but it is not counted as a sale in Axyon.</p>
          )}
          <div className="row" style={{ flexWrap: 'wrap', gap: 8 }}>
            {open && !inv.foreign && inv.receipts !== undefined && can('payments:create') && (
              <button className="btn btn-primary" onClick={() => setPaying(true)}>
                <Wallet size={18} aria-hidden /> Record payment
              </button>
            )}
            {can('invoices:create') && inv.status !== 'void' && (
              <button className={`btn ${open && !(!inv.foreign && inv.receipts !== undefined && can('payments:create')) ? 'btn-primary' : ''}`} onClick={() => setSharing(true)}>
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
            {can('invoices:create') && (
              <Link className="btn btn-ghost" href={`${base}/invoices/new?from=${inv.id}&repeat=1`}>
                <Repeat size={16} aria-hidden /> Repeat
              </Link>
            )}
            {open && can('invoices:edit') && (
              <button className="btn btn-ghost" onClick={() => setCrediting(true)}>
                <FileMinus size={16} aria-hidden /> Credit note
              </button>
            )}
          </div>
        </section>

        {inv.etims && !inv.imported && (
          <EtimsCard companyId={companyId} kind="invoice" docId={inv.id} number={inv.number} etims={inv.etims}
            canSend={can('invoices:create')} canRecord={can('invoices:create')} onChange={reload} />
        )}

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

        {(inv.goods?.length ?? 0) > 0 && (
          <section className="stack" style={{ gap: 8 }}>
            <h2 className="heading">Goods</h2>
            <ul className="goods-list small">
              {inv.goods!.flatMap((g) => g.places.map((p) => (
                <li key={`${g.itemId}.${p.locationId}`}>
                  <b>{g.name}</b>: <span className="figure">{p.sold.toLocaleString('en-KE')}</span>{g.unit ? ` ${g.unit}` : ''} from {p.name}{p.returned > 0 && <>, <span className="figure">{p.returned.toLocaleString('en-KE')}</span> back in stock</>}
                  {p.serials.length > 0 && (
                    <span className="muted" style={{ display: 'block', overflowWrap: 'anywhere' }}>
                      Serial numbers {p.serials.map((s, i) => <span key={s.serial}>{i > 0 && ', '}{s.returned ? <s title="Came back on a credit note">{s.serial}</s> : <span className="mono">{s.serial}</span>}</span>)}
                    </span>
                  )}
                </li>
              )))}
            </ul>
          </section>
        )}
        {(inv.mileage?.length ?? 0) > 0 && (
          <section className="stack" style={{ gap: 8 }}>
            <h2 className="heading">Mileage</h2>
            <ul className="goods-list small">
              {inv.mileage!.map((m) => (
                <li key={m.line}>
                  <span className="figure">{m.trips}</span> {m.trips === 1 ? 'trip' : 'trips'}, <span className="figure">{m.km.toLocaleString('en-KE')} km</span>, <span className="figure">{formatMoney(m.amount)}</span>
                  {m.freed && <span className="muted"> · credited, so these trips can be billed again</span>}
                </li>
              ))}
            </ul>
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
                    <span className="timeline-dot" aria-hidden style={r.reversed ? { background: 'var(--line-strong)', boxShadow: 'none' } : undefined} />
                    <div>
                      <div>
                        <Link href={`${base}/money-in/${r.id}`} style={{ color: 'inherit' }}>
                          <b className="figure" style={r.reversed ? { textDecoration: 'line-through', color: 'var(--ink-muted)' } : undefined}>{formatMoney(r.amount)}</b>
                        </Link>{' '}
                        {r.channel === 'credit' ? 'from the client’s credit' : `by ${CHANNELS[r.channel]}`} <span className="muted">· {formatDate(r.date)}</span>
                      </div>
                      <div className="small muted">
                        {r.reference ? <span className="mono">{r.reference}</span> : r.channel === 'credit' ? 'The money came before the invoice' : 'No reference'}
                        {r.number && <> · receipt <span className="mono">{r.number}</span></>}
                        {r.withheldIncomeTax + r.withheldVat > 0 && ` · ${formatMoney(r.withheldIncomeTax + r.withheldVat)} tax withheld`}
                      </div>
                      {r.reversed && <div className="small" style={{ color: 'var(--critical)' }}>Reversed{r.reversed.reason ? `: ${r.reversed.reason}` : ''}</div>}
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
                  <div style={{ fontWeight: 600, color: 'var(--ink)' }}><span className="mono">{n.number}</span> · <span className="figure">−{own(n.gross, n.foreignGross)}</span></div>
                  <div className="small muted">{formatDate(n.date)} · {n.reason}</div>
                </div>
              </Link>
            ))}
          </section>
        )}

        <RecordFiles companyId={companyId} on="invoice" id={inv.id} />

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
                    <td className="num figure">{formatMoney(l.net)}{l.fx && <span className="fx-beside">{formatMoney(l.fx.net, 'USD')}</span>}</td>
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
              client: c, ...onPaper(inv), paid, credited: inv.foreign?.credited ?? inv.credited, notes: inv.notes, status: inv.status,
              etims: docEtims(inv.etims),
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
        amount={inv.foreign ? inv.foreign.owed || inv.foreign.gross : inv.outstanding > 0 ? inv.outstanding : inv.gross}
        currency={inv.currency}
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
            setNotice(`Credit note ${note.number} issued for ${own(note.gross, note.foreign?.gross)} and posted to your books.`);
            reload();
          }}
        />
      )}

      {paying && (
        <PaymentSheet
          companyId={companyId}
          invoice={sheetInvoiceFrom(inv)}
          paystack={paystack}
          onClose={() => setPaying(false)}
          onRecorded={(r) => {
            setData(r.invoice);
            const withheld = r.withheldIncomeTax + r.withheldVat;
            setNotice(`${formatMoney(r.invoice.receipts?.find((x) => x.id === r.receiptId)?.amount ?? 0)} recorded. ${MATCH[r.match] ?? ''}${withheld ? ` Tax withheld: ${formatMoney(withheld)}.` : ''}`);
          }}
        />
      )}
    </main>
  );
}
