'use client';

import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useRef, useState } from 'react';
import { ErrorNote } from '@/components/ErrorNote';
import { SortTh } from '@/components/SortTh';
import type { AgeBucket, AgedReceivables } from '@/lib/api';
import { todayIso } from '@/lib/money';
import { downloadCsv } from '@/lib/csv';
import { amt, shortDate } from '@/lib/periods';
import { type Column, useRowMotion, useSort } from '@/lib/sort';
import { useApi } from '@/lib/useApi';

type Row = AgedReceivables['clients'][number];
const COLUMNS: Record<'client' | AgeBucket | 'total', Column<Row>> = {
  client: { value: (c) => c.name },
  current: { value: (c) => c.buckets.current, first: 'desc' },
  d1_30: { value: (c) => c.buckets.d1_30, first: 'desc' },
  d31_60: { value: (c) => c.buckets.d31_60, first: 'desc' },
  d61_90: { value: (c) => c.buckets.d61_90, first: 'desc' },
  d90plus: { value: (c) => c.buckets.d90plus, first: 'desc' },
  total: { value: (c) => c.total, first: 'desc' },
};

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
  const { sorted, sort, toggle } = useSort('aged-receivables', data?.clients, COLUMNS, { key: 'total', dir: 'desc' });
  const body = useRef<HTMLTableSectionElement>(null);
  useRowMotion(body, sorted.map((c) => c.clientId ?? c.name).join());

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
              {data.foreignTotal ? <div className="small muted">That includes USD&nbsp;{amt(data.foreignTotal)}, in shillings at the rates of its invoices.</div> : null}
            </div>
            {data.total > 0 && (
              <>
                <div className="ageing" role="img" aria-label={BUCKETS.map((b) => `${b.label}: KES\u00a0${amt(data.totals[b.key])}`).join('; ')}>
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
                <thead>
                  <tr>
                    <SortTh k="client" sort={sort} onSort={toggle}>Client</SortTh>
                    {BUCKETS.map((b) => <SortTh key={b.key} k={b.key} sort={sort} onSort={toggle} num>{b.label}</SortTh>)}
                    <SortTh k="total" sort={sort} onSort={toggle} num>Total</SortTh>
                  </tr>
                </thead>
                <tbody ref={body}>
                  {sorted.map((c) => (
                    <tr key={c.clientId ?? c.name} data-key={c.clientId ?? c.name} className={c.clientId ? 'link' : undefined} onClick={() => c.clientId && router.push(`/c/${companyId}/clients/${c.clientId}`)}>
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
