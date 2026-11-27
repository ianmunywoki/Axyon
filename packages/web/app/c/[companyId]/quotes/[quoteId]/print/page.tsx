'use client';

import { useParams } from 'next/navigation';
import { PrintDocument } from '@/components/PrintDocument';

export default function PrintQuote() {
  const { companyId, quoteId } = useParams<{ companyId: string; quoteId: string }>();
  return <PrintDocument companyId={companyId} kind="quote" id={quoteId} />;
}
