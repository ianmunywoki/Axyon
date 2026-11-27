'use client';

import { useParams } from 'next/navigation';
import { PrintDocument } from '@/components/PrintDocument';

export default function PrintCreditNote() {
  const { companyId, noteId } = useParams<{ companyId: string; noteId: string }>();
  return <PrintDocument companyId={companyId} kind="credit_note" id={noteId} />;
}
