'use client';

import { CircleCheck, CircleX, Copy, LayoutTemplate, Printer, Repeat, Send, Stamp } from 'lucide-react';
import Link from 'next/link';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useEffect, useRef, useState } from 'react';
import { BackLink } from '@/components/Connected';
import { DocTimeline } from '@/components/DocTimeline';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { ErrorNote } from '@/components/ErrorNote';
import { InvoiceDocument } from '@/components/InvoiceDocument';
import { ShareDialog } from '@/components/ShareDialog';
import { RecordFiles } from '@/components/RecordFiles';
import { useCompany } from '@/components/Shell';
import { StatusChip } from '@/components/StatusChip';
import { api, ApiError, type InvoiceDetail, type QuoteDetail } from '@/lib/api';
import { onPaper, own } from '@/lib/dollars';
import { issuedAs } from '@/lib/issued';
import { formatDate, formatMoney, moneyDigits, todayIso } from '@/lib/money';
import { useApi } from '@/lib/useApi';
import { useDocAssets } from '@/lib/useDocAssets';
import { PageSkeleton } from '@/components/Skeleton';

const daysBetween = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
const stamp = (iso: string) => new Date(iso).toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'Africa/Nairobi' });

export default function QuotePage() {
  return (
    <Suspense fallback={<PageSkeleton />}>
      <Quote />
    </Suspense>
  );
}

function Quote() {
  const { companyId, quoteId } = useParams<{ companyId: string; quoteId: string }>();
  const params = useSearchParams();
  const router = useRouter();
  const { look, logoUrl, can, companyName } = useCompany();
  const { company } = useDocAssets(companyId);
  const { data: q, error, reload, setData } = useApi<QuoteDetail>(`/v1/companies/${companyId}/quotes/${quoteId}`);
  const [notice, setNotice] = useState<string | null>(params.get('issued') ? 'Quote created. Send it to the client when you’re ready.' : null);
  const [sharing, setSharing] = useState(false);
  const [answer, setAnswer] = useState<null | boolean>(null);
  const [converting, setConverting] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const base = `/c/${companyId}`;

  if (error) return <main className="page"><ErrorNote message={error} /></main>;
  if (!q) return <PageSkeleton />;
  const today = todayIso();
  const left = daysBetween(today, q.expiryDate);
  const canAct = can('invoices:edit');
  const live = q.status === 'open' || q.status === 'expired';
  const c = q.clientDetails;

  return (
    <main className="invoice-view">
      <div className="invoice-side stack" style={{ gap: 22 }}>
        <div className="stack" style={{ gap: 4 }}>
          <BackLink fallback={{ href: `${base}/quotes`, label: 'Sales · Quotes' }} name={q.number} />
          <div className="row" style={{ flexWrap: 'wrap' }}>
            <h1 className="title" style={{ fontSize: 26, lineHeight: '32px' }}>{q.number}</h1>
            <StatusChip status={q.status} quote />
          </div>
          <p className="muted">Quoted {formatDate(q.issueDate)} · valid until {formatDate(q.expiryDate)}{q.poNumber ? ` · ref ${q.poNumber}` : ''}</p>
        </div>

        {notice && <div className="alert alert-success" role="status"><CircleCheck size={16} aria-hidden style={{ color: 'var(--success)' }} /><span>{notice}</span></div>}
        <ErrorNote message={actionError} />

        <section className="card stack" style={{ gap: 14 }}>
          <div className="row" style={{ gap: 28, flexWrap: 'wrap', alignItems: 'flex-end' }}>
            <div>
              <div className="small muted">Total, with VAT</div>
              <div className="big-figure"><span className="cur">{q.currency ?? 'KES'}</span>{moneyDigits(q.foreign?.gross ?? q.gross)}</div>
              {q.foreign && <span className="fx-beside figure">about {formatMoney(q.gross)} when it was written</span>}
            </div>
            {q.status === 'open' && (
              <div>
                <div className="small muted">Valid for</div>
                <div className="big-figure" style={{ color: left <= 3 ? 'var(--warning-ink)' : undefined }}>{left === 0 ? 'Today' : `${left} day${left === 1 ? '' : 's'}`}</div>
              </div>
            )}
          </div>
          <ValidityBar issued={q.issueDate} expiry={q.expiryDate} today={today} status={q.status} />

          {q.response && (
            <div className={`stamp ${q.status === 'declined' ? 'stamp-no' : ''}`}>
              <Stamp size={16} aria-hidden />
              <span>
                {q.status === 'declined' ? 'Declined' : 'Accepted'}{q.response.name && q.response.name !== 'Recorded by the team' ? <> by <b>{q.response.name}</b></> : ''} · {stamp(q.response.at)}
                <span className="muted"> · {q.response.via === 'client' ? 'by the client, from their link' : 'recorded by your team'}</span>
              </span>
            </div>
          )}
          {q.invoice && (
            <div className="soft-box row" style={{ fontSize: 13 }}>
              <Repeat size={16} aria-hidden className="muted" />
              <span style={{ flex: 1 }}>Invoiced as <b className="mono">{q.invoice.number}</b></span>
              <Link className="btn btn-sm" href={`${base}/invoices/${q.invoice.id}`}>Open invoice</Link>
            </div>
          )}

          <div className="row" style={{ flexWrap: 'wrap', gap: 8 }}>
            {q.status !== 'converted' && q.status !== 'declined' && can('invoices:create') && (
              <button className={`btn ${q.status === 'accepted' ? 'btn-primary' : ''}`} onClick={() => setConverting(true)}><Repeat size={16} aria-hidden /> Turn into invoice</button>
            )}
            {live && can('invoices:create') && (
              <button className={`btn ${q.status === 'open' ? 'btn-primary' : ''}`} onClick={() => setSharing(true)}><Send size={16} aria-hidden /> Send to client</button>
            )}
            <Link className="btn" href={`${base}/quotes/${q.id}/print`} target="_blank" rel="noopener"><Printer size={16} aria-hidden /> PDF or print</Link>
            {can('documents:create') && <Link className="btn btn-ghost" href={`${base}/documents/new?quote=${q.id}`}><LayoutTemplate size={16} aria-hidden /> Make a document</Link>}
            {can('invoices:create') && (
              <Link className="btn btn-ghost" href={`${base}/quotes/new?from=${q.id}&fromQuote=1`}><Copy size={16} aria-hidden /> Duplicate</Link>
            )}
          </div>
          {q.status === 'open' && canAct && (
            <p className="small muted">
              Client answered by phone or email?{' '}
              <button className="link-btn small" onClick={() => setAnswer(true)}>Mark accepted</button> or{' '}
              <button className="link-btn small" onClick={() => setAnswer(false)}>declined</button>
            </p>
          )}
        </section>

        <section className="stack" style={{ gap: 8 }}>
          <h2 className="heading">Client</h2>
          <Link href={`${base}/clients/${c.id}`} className="client-card client-link">
            <div className="client-avatar" aria-hidden>{c.name.slice(0, 2).toUpperCase()}</div>
            <div style={{ minWidth: 0 }}>
              <div style={{ fontWeight: 600, color: 'var(--ink)' }}>{c.name} <span className="code">· {c.code}</span></div>
              <div className="small muted">{c.kraPin ? `KRA PIN ${c.kraPin}` : c.taxId ? `Tax no. ${c.taxId}` : ''}{c.email ? ` · ${c.email}` : ''}</div>
            </div>
          </Link>
        </section>

        <RecordFiles companyId={companyId} on="quote" id={q.id} />

        <section className="stack" style={{ gap: 10 }}>
          <h2 className="heading">Activity</h2>
          <DocTimeline events={q.timeline} base={base} kind="quote" />
        </section>
      </div>

      <aside className="invoice-doc" aria-label="The quote as the client receives it">
        {company ? (
          <InvoiceDocument
            companyId={companyId}
            {...issuedAs(q, company, look)}
            logoUrl={logoUrl}
            letterhead={q.letterhead}
            scale="fit"
            doc={{ kind: 'quote', number: q.number, issueDate: q.issueDate, dueDate: q.expiryDate, termsDays: null, poNumber: q.poNumber, client: c, ...onPaper(q), notes: q.notes }}
          />
        ) : <div className="muted">Loading…</div>}
      </aside>

      <ShareDialog
        open={sharing}
        onClose={() => setSharing(false)}
        onChanged={reload}
        companyId={companyId}
        companyName={q.issuer?.tradingName || q.issuer?.legalName || companyName}
        kind="quote"
        docId={q.id}
        number={q.number}
        client={{ id: c.id, name: q.client, email: c.email, contactName: c.contactName }}
        amount={q.foreign?.gross ?? q.gross}
        currency={q.currency}
        date={q.expiryDate}
      />
      {answer !== null && (
        <AnswerDialog accept={answer} quote={q} companyId={companyId} onClose={() => setAnswer(null)} onDone={(u) => { setAnswer(null); setData(u); setNotice(u.status === 'accepted' ? 'Marked accepted. Turn it into an invoice when the work is confirmed.' : 'Marked declined.'); }} />
      )}
      {converting && (
        <ConfirmDialog
          title={`Turn ${q.number} into an invoice?`}
          body={<>This issues an invoice to <b>{q.client}</b> for <b className="figure">{own(q.gross, q.foreign?.gross)}</b>, dated today, and posts it to your books{q.foreign ? ' at today’s exchange rate' : ''}. The quote is then marked invoiced.{q.status === 'expired' ? ' The quote has expired: check the prices still stand.' : ''}</>}
          confirm={`Issue invoice · ${own(q.gross, q.foreign?.gross)}`}
          onCancel={() => setConverting(false)}
          onConfirm={async () => {
            try {
              const inv = await api<InvoiceDetail>(`/v1/companies/${companyId}/quotes/${q.id}/convert`, { method: 'POST', body: {} });
              router.push(`${base}/invoices/${inv.id}?issued=1`);
            } catch (err) {
              setConverting(false);
              setActionError(err instanceof ApiError ? err.message : 'The invoice could not be issued.');
            }
          }}
        />
      )}
    </main>
  );
}

/** How much of the quote's life has gone: a thin bar from quote date to expiry. */
function ValidityBar({ issued, expiry, today, status }: { issued: string; expiry: string; today: string; status: string }) {
  if (status !== 'open') return null;
  const total = Math.max(1, daysBetween(issued, expiry));
  const gone = Math.min(total, Math.max(0, daysBetween(issued, today)));
  const pct = (gone / total) * 100;
  return (
    <div className="validity" role="img" aria-label={`${Math.round(pct)}% of the validity period has passed`}>
      <span style={{ width: `${pct}%`, background: pct > 80 ? 'var(--warning-dot)' : 'var(--axis)' }} />
    </div>
  );
}

function AnswerDialog({ accept, quote, companyId, onClose, onDone }: { accept: boolean; quote: QuoteDetail; companyId: string; onClose: () => void; onDone: (q: QuoteDetail) => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [name, setName] = useState(quote.clientDetails.contactName ?? '');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => ref.current?.showModal(), []);
  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      onDone(await api<QuoteDetail>(`/v1/companies/${companyId}/quotes/${quote.id}/response`, { method: 'POST', body: { accept, name: name.trim() || undefined } }));
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not record the answer.');
      setBusy(false);
    }
  }
  return (
    <dialog className="dialog" ref={ref} onClose={onClose} aria-labelledby="ans-t">
      <form className="dialog-body" onSubmit={submit}>
        <h2 className="heading" id="ans-t">{accept ? 'Record that the client accepted' : 'Record that the client declined'}</h2>
        <p className="muted small">The timeline shows this was recorded by you, not by the client from their link.</p>
        <ErrorNote message={error} />
        <label className="field">
          <span className="label">Who {accept ? 'accepted' : 'declined'} at {quote.client}</span>
          <input className="input" value={name} maxLength={120} onChange={(e) => setName(e.target.value)} placeholder="Their name" />
        </label>
        <div className="row" style={{ justifyContent: 'flex-end' }}>
          <button type="button" className="btn" onClick={onClose}>Cancel</button>
          <button className={`btn ${accept ? 'btn-primary' : 'btn-danger'}`} disabled={busy}>
            {accept ? <CircleCheck size={16} aria-hidden /> : <CircleX size={16} aria-hidden />} {accept ? 'Mark accepted' : 'Mark declined'}
          </button>
        </div>
      </form>
    </dialog>
  );
}
