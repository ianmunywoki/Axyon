'use client';

import { ArrowLeft, Printer } from 'lucide-react';
import Link from 'next/link';
import { useEffect } from 'react';
import type { CreditNoteDetail, QuoteDetail } from '@/lib/api';
import { docEtims } from '@/lib/etims';
import { issuedAs } from '@/lib/issued';
import { useApi } from '@/lib/useApi';
import { useDocAssets } from '@/lib/useDocAssets';
import { ErrorNote } from './ErrorNote';
import { InvoiceDocument, type DocData } from './InvoiceDocument';
import { useCompany } from './Shell';

/** A quote or credit note alone, at real A4 size, for printing or "Save as PDF". */
export function PrintDocument({ companyId, kind, id }: { companyId: string; kind: 'quote' | 'credit_note'; id: string }) {
  const { look, logoUrl } = useCompany();
  const { company } = useDocAssets(companyId);
  const path = kind === 'quote' ? 'quotes' : 'credit-notes';
  const { data, error } = useApi<QuoteDetail | CreditNoteDetail>(`/v1/companies/${companyId}/${path}/${id}`);

  useEffect(() => {
    if (data) document.title = `${data.number} · ${data.client}`;
  }, [data]);

  if (error) return <main className="page"><ErrorNote message={error} /></main>;
  if (!data || !company) return <main className="page muted" aria-busy>Preparing the document…</main>;
  const doc: DocData =
    kind === 'quote'
      ? (() => {
          const q = data as QuoteDetail;
          return { kind, number: q.number, issueDate: q.issueDate, dueDate: q.expiryDate, termsDays: null, poNumber: q.poNumber, client: q.clientDetails, lines: q.lines, net: q.net, vat: q.vat, gross: q.gross, notes: q.notes };
        })()
      : (() => {
          const c = data as CreditNoteDetail;
          return { kind, number: c.number, issueDate: c.issueDate, dueDate: c.issueDate, termsDays: null, poNumber: null, client: c.clientDetails, lines: c.lines, net: c.net, vat: c.vat, gross: c.gross, notes: null, reason: c.reason, invoiceNumber: c.invoice.number, etims: docEtims(c.etims) };
        })();
  return (
    <main className="print-view">
      <div className="print-bar no-print">
        <Link className="btn btn-ghost" href={`/c/${companyId}/${path}/${id}`}><ArrowLeft size={16} aria-hidden /> Back</Link>
        <span className="small muted">To save a PDF, choose “Save as PDF” as the printer.</span>
        <button className="btn btn-primary" onClick={() => window.print()}><Printer size={16} aria-hidden /> Print or save PDF</button>
      </div>
      <InvoiceDocument companyId={companyId} {...issuedAs(data, company, look)} logoUrl={logoUrl} letterhead={data.letterhead} scale="fit" doc={doc} />
    </main>
  );
}
