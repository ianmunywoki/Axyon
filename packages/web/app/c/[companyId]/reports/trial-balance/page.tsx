'use client';

import { useParams } from 'next/navigation';
import { useState } from 'react';
import { ErrorNote } from '@/components/ErrorNote';
import type { TrialBalance } from '@/lib/api';
import { formatDate, formatMoney, todayIso } from '@/lib/money';
import { useApi } from '@/lib/useApi';

export default function TrialBalancePage() {
  const { companyId } = useParams<{ companyId: string }>();
  const [asOf, setAsOf] = useState(todayIso());
  const { data, error, loading } = useApi<TrialBalance>(`/v1/companies/${companyId}/reports/trial-balance?asOf=${asOf}`);
  const balanced = data && data.totalDebit === data.totalCredit;

  return (
    <main className="page">
      <div className="row-between">
        <div className="stack" style={{ gap: 'var(--space-1)' }}>
          <h1 className="title">Trial balance</h1>
          <p className="muted">Every account with a balance on {formatDate(asOf)}.</p>
        </div>
        <div className="field" style={{ minWidth: 180 }}>
          <label htmlFor="asOf">As of</label>
          <input id="asOf" type="date" className="input" value={asOf} onChange={(e) => e.target.value && setAsOf(e.target.value)} />
        </div>
      </div>
      <ErrorNote message={error} />
      {data && (
        <p className={`chip ${balanced ? 'tone-success' : 'tone-critical'}`} style={{ justifySelf: 'start' }}>
          <span className="dot" aria-hidden />
          {balanced ? 'Debits equal credits' : 'Out of balance: contact support'}
        </p>
      )}
      <div className="table-wrap">
        <table className="table" aria-busy={loading}>
          <thead><tr><th>Code</th><th>Account</th><th className="num">Debit</th><th className="num">Credit</th></tr></thead>
          <tbody>
            {data?.lines.length === 0 && (
              <tr><td colSpan={4} className="muted">Nothing posted yet.</td></tr>
            )}
            {data?.lines.map((l) => (
              <tr key={l.code}>
                <td className="mono">{l.code}</td>
                <td>{l.name}</td>
                <td className="num figure">{l.debit ? formatMoney(l.debit) : ''}</td>
                <td className="num figure">{l.credit ? formatMoney(l.credit) : ''}</td>
              </tr>
            ))}
          </tbody>
          {data && (
            <tfoot>
              <tr><td colSpan={2}>Total</td><td className="num figure">{formatMoney(data.totalDebit)}</td><td className="num figure">{formatMoney(data.totalCredit)}</td></tr>
            </tfoot>
          )}
        </table>
      </div>
    </main>
  );
}
