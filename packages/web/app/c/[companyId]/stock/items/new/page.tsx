'use client';

import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { StockItemForm } from '@/components/StockItemForm';
import { StockTabs } from '@/components/StockTabs';

export default function NewStockItemPage() {
  const { companyId } = useParams<{ companyId: string }>();
  const router = useRouter();
  return (
    <main className="page page-narrow">
      <StockTabs companyId={companyId} />
      <Link className="small" href={`/c/${companyId}/stock`}>← Stock</Link>
      <h1 className="title">New item</h1>
      <p className="lead">Something you buy and sell. Add it once; receive it, count it and sell it from then on.</p>
      <StockItemForm companyId={companyId} onSaved={(i) => router.push(`/c/${companyId}/stock/items/${i.id}`)} />
    </main>
  );
}
