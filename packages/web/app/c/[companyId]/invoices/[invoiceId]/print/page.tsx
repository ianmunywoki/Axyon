'use client';

import { ArrowLeft, Printer } from 'lucide-react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useEffect } from 'react';
import { ErrorNote } from '@/components/ErrorNote';
import { InvoiceDocument } from '@/components/InvoiceDocument';
import { useCompany } from '@/components/Shell';
import type { InvoiceDetail } from '@/lib/api';
import { onPaper } from '@/lib/dollars';
import { useApi } from '@/lib/useApi';
import { issuedAs } from '@/lib/issued';
import { useDocAssets } from '@/lib/useDocAssets';

/** The invoice alone, at real A4 size. Print it, or choose "Save as PDF" in the print window. */
export default function PrintInvoice() {
  const { companyId, invoiceId } = useParams<{ companyId: string; invoiceId: string }>();
  const { look, logoUrl } = useCompany();
  const { company } = useDocAssets(companyId);
  const { data: inv, error } = useApi<InvoiceDetail>(`/v1/companies/${companyId}/invoices/${invoiceId}`);

  useEffect(() => {
    if (inv) document.title = `${inv.number} · ${inv.client}`;
  }, [inv]);

  if (error) return <main className="page"><ErrorNote message={error} /></main>;
  if (!inv || !company) return <main className="page muted" aria-busy>Preparing the invoice…</main>;
  return (
    <main className="print-view">
      <div className="print-bar no-print">
        <Link className="btn btn-ghost" href={`/c/${companyId}/invoices/${invoiceId}`}><ArrowLeft size={16} aria-hidden /> Back</Link>
        <span className="small muted">To save a PDF, choose “Save as PDF” as the printer.</span>
        <button className="btn btn-primary" onClick={() => window.print()}><Printer size={16} aria-hidden /> Print or save PDF</button>
      </div>
      <InvoiceDocument
        companyId={companyId}
        {...issuedAs(inv, company, look)}
        logoUrl={logoUrl}
        letterhead={inv.letterhead}
        scale="fit"
        doc={{
          number: inv.number, issueDate: inv.issueDate, dueDate: inv.dueDate, termsDays: inv.termsDays, poNumber: inv.poNumber,
          client: inv.clientDetails, ...onPaper(inv), paid: inv.gross - inv.credited - inv.outstanding, credited: inv.foreign?.credited ?? inv.credited,
          notes: inv.notes, status: inv.status,
        }}
      />
    </main>
  );
}
