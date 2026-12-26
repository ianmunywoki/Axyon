'use client';

import { ArrowLeft, Printer } from 'lucide-react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useEffect } from 'react';
import { ErrorNote } from '@/components/ErrorNote';
import { InvoiceDocument } from '@/components/InvoiceDocument';
import { useCompany } from '@/components/Shell';
import type { ReceiptDetail } from '@/lib/api';
import { issuedAs } from '@/lib/issued';
import { useApi } from '@/lib/useApi';
import { useDocAssets } from '@/lib/useDocAssets';
import { receiptDoc } from '../receiptDoc';

/** The receipt alone (or the note of credit used), at real A4 size. Print it, or choose "Save as PDF" in the print window. */
export default function PrintReceipt() {
  const { companyId, receiptId } = useParams<{ companyId: string; receiptId: string }>();
  const { look, logoUrl } = useCompany();
  const { company } = useDocAssets(companyId);
  const { data: r, error } = useApi<ReceiptDetail>(`/v1/companies/${companyId}/receipts/${receiptId}`);

  useEffect(() => {
    if (r) document.title = `${r.number ?? (r.channel === 'credit' ? 'Credit used' : 'Receipt')} · ${r.client}`;
  }, [r]);

  if (error) return <main className="page"><ErrorNote message={error} /></main>;
  if (!r || !company) return <main className="page muted" aria-busy>Preparing it…</main>;
  return (
    <main className="print-view">
      <div className="print-bar no-print">
        <Link className="btn btn-ghost" href={`/c/${companyId}/money-in/${receiptId}`}><ArrowLeft size={16} aria-hidden /> Back</Link>
        <span className="small muted">To save a PDF, choose “Save as PDF” as the printer.</span>
        <button className="btn btn-primary" onClick={() => window.print()}><Printer size={16} aria-hidden /> Print or save PDF</button>
      </div>
      <InvoiceDocument companyId={companyId} {...issuedAs(r, company, look)} logoUrl={logoUrl} letterhead={r.letterhead} scale="fit" doc={receiptDoc(r)} />
    </main>
  );
}
