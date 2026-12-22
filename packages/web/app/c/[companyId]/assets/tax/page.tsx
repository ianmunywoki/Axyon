'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useState } from 'react';
import { AssetTabs } from '@/components/AssetTabs';
import { ErrorNote } from '@/components/ErrorNote';
import { PageSkeleton } from '@/components/Skeleton';
import type { TaxData } from '@/lib/assets';
import { formatDate, formatMoney } from '@/lib/money';
import { useApi } from '@/lib/useApi';
import '@/app/assets.css';

const fig = (c: number | null) => (c === null ? '–' : formatMoney(c).replace(/\.00$/, ''));
const pct = (bp: number) => `${Number((bp / 100).toFixed(2))}%`;

/**
 * Book depreciation beside the capital allowances (wear and tear) the Income Tax Act gives for the
 * same assets, for one year. Working figures for the accountant: the rules are a draft until one
 * has reviewed them, and Axyon takes no tax position.
 */
export default function AssetTaxPage() {
  const { companyId } = useParams<{ companyId: string }>();
  const [year, setYear] = useState<number | null>(null);
  const { data, error, loading } = useApi<TaxData>(`/v1/companies/${companyId}/assets/tax${year ? `?year=${year}` : ''}`);

  if (error) return <main className="page page-narrow"><ErrorNote message={error} /></main>;
  if (!data) return <PageSkeleton narrow />;
  const t = data.totals;

  return (
    <main className="page page-narrow">
      <AssetTabs companyId={companyId} />
      <div className="row-between" style={{ gap: 12, flexWrap: 'wrap' }}>
        <h1 className="title">Tax view</h1>
        <label className="field no-print" style={{ minWidth: 120 }}>
          <span className="sr-only">Year</span>
          <select className="select" value={data.year} onChange={(e) => setYear(Number(e.target.value))}>
            {data.years.map((y) => <option key={y} value={y}>{y}</option>)}
          </select>
        </label>
      </div>
      <p className="lead">
        In {data.year} the books charged <b className="figure" style={{ color: 'var(--ink)' }}>{fig(t.bookDepreciation)}</b> of depreciation. The capital allowances worked out here come to <b className="figure" style={{ color: 'var(--ink)' }}>{fig(t.allowance)}</b>
        {t.difference !== 0 && <>, {fig(Math.abs(t.difference))} {t.difference > 0 ? 'less' : 'more'}</>}.
      </p>
      {data.rules.status !== 'approved' && (
        <p className="note note-warning" role="note">
          Draft: no accountant has reviewed these rates yet ({data.rules.id}). Use the figures as a working paper, not as your return. Axyon does not decide your tax position.
        </p>
      )}

      <div className="table-wrap" aria-busy={loading}>
        <table className="table">
          <caption className="sr-only">Assets in {data.year}: depreciation in the books beside the capital allowance for the year</caption>
          <thead>
            <tr>
              <th>Asset</th><th>Class</th><th className="num">Cost</th><th className="num">Book depreciation</th>
              <th className="num">Written down, start</th><th className="num">Allowance</th><th className="num">Written down, end</th><th className="num">On disposal</th>
            </tr>
          </thead>
          <tbody>
            {data.lines.map((l) => (
              <tr key={l.id}>
                <td><Link href={`/c/${companyId}/assets/${l.id}`}>{l.name}</Link><span className="small muted" style={{ display: 'block' }}><span className="code">{l.tag}</span> · {formatDate(l.acquiredOn)}{l.disposedOn ? ` · disposed ${formatDate(l.disposedOn)}` : ''}</span></td>
                <td className="small">{l.taxClass ? <>{l.taxClass.name}<span className="muted" style={{ display: 'block' }}>{l.taxClass.firstYearBp ? `${pct(l.taxClass.firstYearBp)} first year, then ${pct(l.taxClass.rateBp)}` : `${pct(l.taxClass.rateBp)} a year`}</span></> : <span className="muted">No class set</span>}</td>
                <td className="num figure">{fig(l.cost)}</td>
                <td className="num figure">{fig(l.bookDepreciation)}{l.bookGain !== null && <span className="small muted" style={{ display: 'block' }}>{l.bookGain >= 0 ? `gain ${fig(l.bookGain)}` : `loss ${fig(-l.bookGain)}`}</span>}</td>
                <td className="num figure">{fig(l.writtenDownStart)}</td>
                <td className="num figure">{fig(l.allowance)}</td>
                <td className="num figure">{fig(l.writtenDownEnd)}</td>
                <td className="num figure">{l.balancing === null ? '–' : l.balancing >= 0 ? `${fig(l.balancing)} over` : `${fig(-l.balancing)} under`}</td>
              </tr>
            ))}
            {data.lines.length === 0 && <tr><td colSpan={8} className="muted">No assets in {data.year}.</td></tr>}
          </tbody>
          {data.lines.length > 0 && (
            <tfoot>
              <tr>
                <th scope="row" colSpan={3}>Total</th>
                <td className="num figure"><b>{fig(t.bookDepreciation)}</b></td><td /><td className="num figure"><b>{fig(t.allowance)}</b></td><td />
                <td className="num figure">{t.balancing === 0 ? '–' : t.balancing > 0 ? `${fig(t.balancing)} over` : `${fig(-t.balancing)} under`}</td>
              </tr>
            </tfoot>
          )}
        </table>
      </div>
      <p className="small muted" style={{ margin: 0 }}>“On disposal” sets what the asset sold for against its written-down value for tax: over is taxable, under is a further deduction. Your accountant confirms how it is treated.</p>
      {data.unclassified > 0 && <p className="note note-info" role="note">{data.unclassified === 1 ? 'One asset is' : `${data.unclassified} assets are`} in a category with no tax class, so no allowance is worked out. Set the class on the category.</p>}
      {data.smallItems.count > 0 && (
        <p className="small" style={{ margin: 0 }}>
          Small items bought in {data.year}: {data.smallItems.count}, costing <span className="figure">{fig(data.smallItems.cost)}</span>. They were expensed when bought; whether they are deducted in full ({pct(data.smallItems.rateBp)}) is for your accountant to confirm.
        </p>
      )}

      <section className="card asset-section" aria-labelledby="src-h">
        <h2 className="heading" id="src-h" style={{ fontSize: 15 }}>Where the rates come from</h2>
        <ul className="asset-books">
          {data.rules.sources.map((s) => (
            <li key={s.url} style={{ display: 'block' }}>
              <a href={s.url} target="_blank" rel="noopener noreferrer">{s.title}</a>
              <span className="small muted" style={{ display: 'block' }}>{s.note} Read {formatDate(s.checked)}.</span>
            </li>
          ))}
        </ul>
        {data.rules.openQuestions.length > 0 && (
          <>
            <h3 className="small" style={{ margin: 0, fontWeight: 600 }}>Still to confirm with an accountant</h3>
            <ul className="small muted" style={{ margin: 0, paddingLeft: 18 }}>{data.rules.openQuestions.map((q) => <li key={q}>{q}</li>)}</ul>
          </>
        )}
        <p className="small muted" style={{ margin: 0 }}>Rules in effect from {formatDate(data.rules.effectiveFrom)}.</p>
      </section>
    </main>
  );
}
