'use client';

import { Landmark, TriangleAlert } from 'lucide-react';
import Link from 'next/link';
import type { PayoutDispute, PayoutsGlance } from '@/lib/api';
import { disputeWords, holdingWords } from '@/lib/payouts';
import { useApi } from '@/lib/useApi';
import { plural } from '@/lib/viz/format';
import '@/app/payouts.css';

/** A payment a client's bank is questioning: one line for each, red only while it waits for the company. */
export function DisputeNote({ d, base }: { d: PayoutDispute; base: string }) {
  const w = disputeWords(d);
  return (
    <p className="po-note" role="note">
      <TriangleAlert size={16} aria-hidden style={{ color: d.waitingForYou ? 'var(--critical)' : 'var(--ink-muted)' }} />
      <span>
        <b>{w.what}</b> <span className="po-next">{w.next}{d.receiptId && <> <Link href={`${base}/money-in/${d.receiptId}`}>See the payment</Link></>}</span>
      </span>
    </p>
  );
}

/** On Money in: what Paystack holds, in one line, and any dispute. Nothing at all for a company that doesn't use Paystack. */
export function PaystackLine({ companyId, today }: { companyId: string; today: string }) {
  const { data } = useApi<PayoutsGlance>(`/v1/companies/${companyId}/payouts/glance`);
  if (!data || (!data.show && data.disputes.length === 0)) return null;
  const base = `/c/${companyId}`;
  return (
    <div className="po-notes">
      {data.disputes.map((d) => <DisputeNote key={d.id} d={d} base={base} />)}
      {data.show && (
        <p className="po-note">
          <Landmark size={16} aria-hidden className="muted" />
          <span>{holdingWords(data.holding, today)}{data.held > 0 && <> <b>{plural(data.held, 'payout')} {data.held === 1 ? 'needs' : 'need'} a look.</b></>} <Link href={`${base}/money-in/payouts`}>Paystack payouts</Link></span>
        </p>
      )}
    </div>
  );
}
