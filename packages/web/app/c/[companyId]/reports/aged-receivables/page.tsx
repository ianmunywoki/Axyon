'use client';

import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useState } from 'react';
import { ErrorNote } from '@/components/ErrorNote';
import type { AgeBucket, AgedReceivables } from '@/lib/api';
import { todayIso } from '@/lib/money';
import { amt, downloadCsv, shortDate } from '@/lib/periods';
import { useApi } from '@/lib/useApi';

const BUCKETS: { key: AgeBucket; label: string; color: string }[] = [
  { key: 'current', label: 'Not due yet', color: 'var(--success)' },
  { key: 'd1_30', label: '1–30 days late', color: '#e0a800' },
  { key: 'd31_60', label: '31–60', color: '#e07b00' },
  { key: 'd61_90', label: '61–90', color: '#d1492e' },
  { key: 'd90plus', label: 'Over 90', color: 'var(--critical)' },
];

export default function AgedReceivablesPage() {
  const { companyId } = useParams<{ companyId: string }>();
  const router = useRouter();
  const [asOf, setAsOf] = useState(todayIso());
  const { data, error } = useApi<AgedReceivables>(`/v1/companies/${companyId}/reports/aged-receivables?asOf=${asOf}`);

  return (
    <main className="page page-narrow">
      <div className="stack" style={{ gap: 4 }}>
        <Link href={`/c/${companyId}/reports`} className="small no-print">← Reports</Link>
        <h1 className="title">Money owed by age</h1>
      </div>
      <div className="report-bar">
        <div className="field"><label htmlFor="asof">As at</label><input id="asof" type="date" className="input" value={asOf} onChange={(e) => setAsOf(e.target.value)} /></div>
        {data && (
          <button className="btn btn-ghost" style={{ marginLeft: 'auto' }} onClick={() => downloadCsv(`money-owed-${asOf}.csv`, [
            ['Client', 'Client ID', ...BUCKETS.map((b) => b.label), 'Total'],
            ...data.clients.map((c) => [c.name, c.code ?? '', ...BUCKETS.map((b) => c.buckets[b.key] / 100), c.total / 100]),
          ])}>Excel (CSV)</button>
        )}
      </div>
      <ErrorNote message={error} />
      {data && (
        <>
          <section className="card stack" style={{ gap: 14 }}>
            <div>
              <div className="small muted">Clients owe you, as at {shortDate(data.asOf)}</div>
              <div className="big-figure"><span className="cur">KES</span>{amt(data.total)}</div>
            </div>
            {data.total > 0 && (
              <>
                <div className="ageing" role="img" aria-label={BUCKETS.map((b) => `${b.label}: KES ${amt(data.totals[b.key])}`).join('; ')}>
                  {BUCKETS.map((b) => data.totals[b.key] > 0 && <span key={b.key} style={{ width: `${(data.totals[b.key] / data.total) * 100}%`, background: b.color }} />)}
                </div>
                <div className="legend">
                  {BUCKETS.map((b) => <span key={b.key}><i style={{ background: b.color }} />{b.label} · <span className="figure">{amt(data.totals[b.key])}</span></span>)}
                </div>
              </>
            )}
          </section>
          {data.clients.length === 0 ? (
            <div className="card empty"><p className="heading">Nobody owes you anything</p></div>
          ) : (
            <div className="table-wrap">
              <table className="table">
                <thead><tr><th>Client</th>{BUCKETS.map((b) => <th key={b.key} className="num">{b.label}</th>)}<th className="num">Total</th></tr></thead>
                <tbody>
                  {data.clients.map((c) => (
                    <tr key={c.clientId ?? c.name} className={c.clientId ? 'link' : undefined} onClick={() => c.clientId && router.push(`/c/${companyId}/clients/${c.clientId}`)}>
                      <td>{c.name}{c.code && <span className="code" style={{ display: 'block' }}>{c.code}</span>}</td>
                      {BUCKETS.map((b) => <td key={b.key} className="num figure" style={c.buckets[b.key] && b.key !== 'current' ? { color: b.color } : undefined}>{c.buckets[b.key] ? amt(c.buckets[b.key]) : <span className="muted">–</span>}</td>)}
                      <td className="num figure" style={{ fontWeight: 600 }}>{amt(c.total)}</td>
                    </tr>
                  ))}
                </tbody>
                <tfoot><tr><td>Total</td>{BUCKETS.map((b) => <td key={b.key} className="num figure">{amt(data.totals[b.key])}</td>)}<td className="num figure">{amt(data.total)}</td></tr></tfoot>
              </table>
            </div>
          )}
        </>
      )}
    </main>
  );
}
