'use client';

import { Download, Printer } from 'lucide-react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useState } from 'react';
import { ErrorNote } from '@/components/ErrorNote';
import { useCompany } from '@/components/Shell';
import type { ProfitAndLoss } from '@/lib/api';
import { DIVISIONS } from '@/lib/labels';
import { PRESETS, amt, downloadCsv, presetRange, previousRange, shortDate, type Preset } from '@/lib/periods';
import { useApi } from '@/lib/useApi';

export default function ProfitAndLossPage() {
  const { companyId } = useParams<{ companyId: string }>();
  const { companyName } = useCompany();
  const [preset, setPreset] = useState<Preset>('this_month');
  const [range, setRange] = useState(presetRange('this_month'));
  const [basis, setBasis] = useState<'accrual' | 'cash'>('accrual');
  const [division, setDivision] = useState('');
  const [compare, setCompare] = useState<'none' | 'previous' | 'last_year'>('previous');
  const prev = compare === 'previous' ? previousRange(preset, range) : null;
  const q = new URLSearchParams({ from: range.from, to: range.to, basis, compare, ...(division ? { division } : {}), ...(prev ?? {}) });
  const { data: pl, error, loading } = useApi<ProfitAndLoss>(`/v1/companies/${companyId}/reports/profit-and-loss?${q}`);

  const profit = pl?.totals.profitAfterTax ?? 0;
  const before = pl?.compareTotals?.profitAfterTax ?? null;
  const maxDiv = Math.max(1, ...(pl?.byDivision ?? []).map((d) => Math.abs(d.revenue)));

  // Money paid back with no invoice or bill to trace: shown apart, never guessed into the profit.
  const apart = pl?.untracedRefunds;
  const refunds = !apart ? [] : ([['clients', 'Paid back to clients'], ['suppliers', 'Paid back by suppliers']] as const)
    .map(([key, label]) => ({ key, label, now: apart[key], then: apart.compare?.[key] ?? null })).filter((r) => r.now || r.then);

  function exportCsv() {
    if (!pl) return;
    const rows: (string | number)[][] = [[`Profit and loss, ${companyName}`], [`${pl.from} to ${pl.to}, ${pl.basis} basis${pl.division ? `, ${pl.division}` : ''}`], [], ['Section', 'Code', 'Account', 'Amount', ...(pl.compare ? ['Compare'] : [])]];
    for (const s of pl.sections) for (const a of s.accounts) rows.push([s.label, a.code, a.name, a.amount / 100, ...(pl.compare ? [(a.compare ?? 0) / 100] : [])]);
    rows.push(['Profit', '', '', pl.totals.profitAfterTax / 100]);
    for (const r of refunds) rows.push(['Not in the profit', '', r.label, r.now / 100, ...(pl.compare ? [(r.then ?? 0) / 100] : [])]);
    downloadCsv(`profit-and-loss-${pl.to}.csv`, rows);
  }

  const Line = ({ label, now, then, cls }: { label: string; now: number; then: number | null | undefined; cls?: string }) => (
    <div className={`pl-line ${cls ?? ''}`}>
      <span>{label}</span>
      <span className="num">{amt(now)}</span>
      <span className="num muted">{then === null || then === undefined ? '' : amt(then)}</span>
    </div>
  );

  return (
    <main className="page page-narrow">
      <div className="stack" style={{ gap: 4 }}>
        <Link href={`/c/${companyId}/reports`} className="small no-print">← Reports</Link>
        <h1 className="title">Profit and loss</h1>
        <p className="muted">{companyName} · {pl ? `${shortDate(pl.from)} to ${shortDate(pl.to)}` : '…'} · {basis === 'cash' ? 'cash basis: income when paid' : 'accrual basis: income when invoiced'}{division ? ` · ${division}` : ''}</p>
      </div>

      <div className="report-bar">
        <div className="field">
          <label htmlFor="period">Period</label>
          <select id="period" className="select" value={preset} onChange={(e) => { const p = e.target.value as Preset; setPreset(p); if (p !== 'custom') setRange(presetRange(p)); }}>
            {PRESETS.map((p) => <option key={p.value} value={p.value}>{p.label}</option>)}
          </select>
        </div>
        {preset === 'custom' && (
          <>
            <div className="field"><label htmlFor="from">From</label><input id="from" type="date" className="input" value={range.from} onChange={(e) => setRange((r) => ({ ...r, from: e.target.value }))} /></div>
            <div className="field"><label htmlFor="to">To</label><input id="to" type="date" className="input" value={range.to} onChange={(e) => setRange((r) => ({ ...r, to: e.target.value }))} /></div>
          </>
        )}
        <div className="field">
          <label htmlFor="div">Division</label>
          <select id="div" className="select" value={division} onChange={(e) => setDivision(e.target.value)}>
            <option value="">Whole company</option>
            {DIVISIONS.map((d) => <option key={d} value={d}>{d}</option>)}
          </select>
        </div>
        <div className="field">
          <label htmlFor="cmp">Compare with</label>
          <select id="cmp" className="select" value={compare} onChange={(e) => setCompare(e.target.value as typeof compare)}>
            <option value="none">Nothing</option>
            <option value="previous">The period before</option>
            <option value="last_year">Same period last year</option>
          </select>
        </div>
        <div className="segmented" role="group" aria-label="Basis" style={{ marginLeft: 'auto' }}>
          <button aria-pressed={basis === 'accrual'} onClick={() => setBasis('accrual')}>Accrual</button>
          <button aria-pressed={basis === 'cash'} onClick={() => setBasis('cash')}>Cash</button>
        </div>
      </div>

      <ErrorNote message={error} />

      {pl && (
        <>
          <section className="card" aria-live="polite">
            <div className="small muted">{profit >= 0 ? 'Profit' : 'Loss'} for the period</div>
            <div className="big-figure" style={{ color: profit < 0 ? 'var(--critical)' : undefined }}><span className="cur">KES</span>{amt(Math.abs(profit))}</div>
            {before !== null && (
              <p className="small muted" style={{ marginTop: 4 }}>
                {before === 0 ? 'Nothing to compare with.' : `${profit >= before ? 'Up' : 'Down'} KES ${amt(Math.abs(profit - before))} on ${shortDate(pl.compare!.from)} to ${shortDate(pl.compare!.to)}.`}
              </p>
            )}
          </section>

          <section className="card" aria-busy={loading}>
            <div className="pl-line small muted" style={{ borderBottom: 0 }}><span /><span className="num">{shortDate(pl.from)}–{shortDate(pl.to)}</span><span className="num">{pl.compare ? `${shortDate(pl.compare.from)}–${shortDate(pl.compare.to)}` : ''}</span></div>
            {pl.sections.length === 0 && <p className="muted" style={{ padding: 8 }}>Nothing posted in this period.</p>}
            {pl.sections.map((s) => (
              <div key={s.key} style={{ marginBottom: 14 }}>
                <div className="eyebrow" style={{ padding: '10px 4px 2px' }}>{s.label}</div>
                {s.accounts.map((a) => <Line key={a.code} label={a.name} now={a.amount} then={a.compare} />)}
                <Line label={`Total ${s.label.toLowerCase()}`} now={s.total} then={s.compareTotal} cls="total" />
                {s.key === 'costOfServices' && <Line label="Gross profit" now={pl.totals.grossProfit} then={pl.compareTotals?.grossProfit} cls="key" />}
                {s.key === 'operatingExpenses' && <Line label="Operating profit" now={pl.totals.operatingProfit} then={pl.compareTotals?.operatingProfit} cls="key" />}
              </div>
            ))}
            {pl.sections.length > 0 && <Line label={profit >= 0 ? 'Profit' : 'Loss'} now={pl.totals.profitAfterTax} then={pl.compareTotals?.profitAfterTax} cls="key" />}
            {refunds.length > 0 && (
              <div style={{ marginTop: 14 }}>
                <div className="eyebrow" style={{ padding: '10px 4px 2px' }}>Not in the profit{pl.division ? ', whole company' : ''}</div>
                {refunds.map((r) => <Line key={r.key} label={r.label} now={r.now} then={r.then} />)}
                <p className="small muted" style={{ padding: '8px 4px 0', margin: 0 }}>These entries name no invoice or bill, so Axyon can’t tell how much was VAT or which income or cost to lower.</p>
              </div>
            )}
          </section>

          {pl.byDivision.length > 0 && (
            <section className="card stack" style={{ gap: 12 }}>
              <h2 className="heading">Income by division</h2>
              {pl.byDivision.sort((a, b) => b.revenue - a.revenue).map((d) => (
                <div key={d.key} style={{ display: 'grid', gridTemplateColumns: '170px 1fr 140px', gap: 12, alignItems: 'center' }}>
                  <span>{d.key}</span>
                  <div className="div-bar" style={{ width: `${(Math.abs(d.revenue) / maxDiv) * 100}%` }} />
                  <span className="num figure">{amt(d.revenue)}</span>
                </div>
              ))}
            </section>
          )}

          <div className="row no-print" style={{ justifyContent: 'flex-end' }}>
            <button className="btn btn-ghost" onClick={exportCsv}><Download size={16} aria-hidden /> Excel (CSV)</button>
            <button className="btn btn-ghost" onClick={() => window.print()}><Printer size={16} aria-hidden /> PDF or print</button>
          </div>
        </>
      )}
    </main>
  );
}
