'use client';

import { FileMinus, Printer, Send } from 'lucide-react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useState } from 'react';
import { BackLink } from '@/components/Connected';
import { DocTimeline } from '@/components/DocTimeline';
import { ErrorNote } from '@/components/ErrorNote';
import { EtimsCard } from '@/components/EtimsCard';
import { InvoiceDocument } from '@/components/InvoiceDocument';
import { ShareDialog } from '@/components/ShareDialog';
import { useCompany } from '@/components/Shell';
import type { CreditNoteDetail } from '@/lib/api';
import { onPaper } from '@/lib/dollars';
import { docEtims } from '@/lib/etims';
import { issuedAs } from '@/lib/issued';
import { formatDate, formatMoney, moneyDigits } from '@/lib/money';
import { useApi } from '@/lib/useApi';
import { useDocAssets } from '@/lib/useDocAssets';
import { PageSkeleton } from '@/components/Skeleton';

export default function CreditNotePage() {
  const { companyId, noteId } = useParams<{ companyId: string; noteId: string }>();
  const { look, logoUrl, can, companyName } = useCompany();
  const { company } = useDocAssets(companyId);
  const { data: n, error, reload } = useApi<CreditNoteDetail>(`/v1/companies/${companyId}/credit-notes/${noteId}`);
  const [sharing, setSharing] = useState(false);
  const base = `/c/${companyId}`;

  if (error) return <main className="page"><ErrorNote message={error} /></main>;
  if (!n) return <PageSkeleton />;
  const c = n.clientDetails;

  return (
    <main className="invoice-view">
      <div className="invoice-side stack" style={{ gap: 22 }}>
        <div className="stack" style={{ gap: 4 }}>
          <BackLink fallback={{ href: `${base}/invoices/${n.invoice.id}`, label: `Invoice ${n.invoice.number}` }} name={n.number} />
          <div className="row" style={{ flexWrap: 'wrap' }}>
            <h1 className="title" style={{ fontSize: 26, lineHeight: '32px' }}>{n.number}</h1>
            <span className="chip tone-critical"><FileMinus size={13} aria-hidden /> Credit note</span>
          </div>
          <p className="muted">Issued {formatDate(n.issueDate)} · against <Link className="mono" href={`${base}/invoices/${n.invoice.id}`}>{n.invoice.number}</Link></p>
        </div>
        <section className="card stack" style={{ gap: 14 }}>
          <div>
            <div className="small muted">Credited, with VAT</div>
            <div className="big-figure"><span className="cur">{n.currency ?? 'KES'}</span>−{moneyDigits(n.foreign?.gross ?? n.gross)}</div>
            {n.foreign && <span className="fx-beside figure">{formatMoney(n.gross)}, at the invoice’s own rate</span>}
          </div>
          <div className="soft-box" style={{ fontSize: 13 }}><span className="muted">Reason · </span>{n.reason}</div>
          <p className="small muted">Revenue {formatMoney(n.net)} and output VAT {formatMoney(n.vat)} were reversed in your books on {formatDate(n.issueDate)}.</p>
          <div className="row" style={{ flexWrap: 'wrap', gap: 8 }}>
            {can('invoices:create') && <button className="btn btn-primary" onClick={() => setSharing(true)}><Send size={16} aria-hidden /> Send to client</button>}
            <Link className="btn" href={`${base}/credit-notes/${n.id}/print`} target="_blank" rel="noopener"><Printer size={16} aria-hidden /> PDF or print</Link>
          </div>
        </section>
        {n.etims && (
          <EtimsCard companyId={companyId} kind="credit_note" docId={n.id} number={n.number} etims={n.etims}
            canSend={can('invoices:create')} canRecord={can('invoices:edit')} onChange={reload} />
        )}
        <section className="stack" style={{ gap: 10 }}>
          <h2 className="heading">Activity</h2>
          <DocTimeline events={n.timeline} base={base} kind="credit_note" />
        </section>
      </div>
      <aside className="invoice-doc" aria-label="The credit note as the client receives it">
        {company ? (
          <InvoiceDocument
            companyId={companyId}
            {...issuedAs(n, company, look)}
            logoUrl={logoUrl}
            letterhead={n.letterhead}
            scale="fit"
            doc={{ kind: 'credit_note', number: n.number, issueDate: n.issueDate, dueDate: n.issueDate, termsDays: null, poNumber: null, client: c, ...onPaper(n), notes: null, reason: n.reason, invoiceNumber: n.invoice.number }}
          />
        ) : <div className="muted">Loading…</div>}
      </aside>
      <ShareDialog
        open={sharing}
        onClose={() => setSharing(false)}
        onChanged={reload}
        companyId={companyId}
        companyName={n.issuer?.tradingName || n.issuer?.legalName || companyName}
        kind="credit_note"
        docId={n.id}
        number={n.number}
        client={{ id: c.id, name: n.client, email: c.email, contactName: c.contactName }}
        amount={n.foreign?.gross ?? n.gross}
        currency={n.currency}
        date={n.issueDate}
      />
    </main>
  );
}
