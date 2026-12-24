'use client';

import { ChevronRight, Download, Printer, TriangleAlert } from 'lucide-react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useState } from 'react';
import { ErrorNote } from '@/components/ErrorNote';
import { useCompany } from '@/components/Shell';
import type { ProfitAndLoss, UntracedSide } from '@/lib/api';
import { DIVISIONS } from '@/lib/labels';
import { PRESETS, amt, downloadCsv, presetRange, previousRange, shortDate, type Preset } from '@/lib/periods';
import { useApi } from '@/lib/useApi';
import '@/app/cash-result.css';

/** What the cash basis comes to for a company with goods. Never "profit". */
const GOODS_RESULT = 'Cash result before the cost of goods';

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

  // The cash basis: what is kept out of the result, each on its own line. A company with goods has no
  // cost of goods in it, so there it is never called profit.
  const untraced = pl?.cash?.untraced ?? null;
  const goods = pl?.cash?.goods ?? null;
  const name = goods ? GOODS_RESULT : profit >= 0 ? 'Profit' : 'Loss';
  const apart: { key: string; label: string; now: number; then: number | null; side?: UntracedSide }[] = [
    ...(goods ? [{ key: 'stock', label: 'Paid for stock', now: goods.paidForStock, then: goods.comparePaid }] : []),
    ...(untraced ? [
      { key: 'in', label: 'Came in, not traced', now: untraced.in.amount, then: untraced.in.compare, side: untraced.in },
      { key: 'out', label: 'Went out, not traced', now: untraced.out.amount, then: untraced.out.compare, side: untraced.out },
    ] : []),
  ];
  const [open, setOpen] = useState<string | null>(null);
  const notices = !pl ? [] : [
    ...(goods ? [`This is not a profit. It leaves out what your goods cost you: the ordinary report puts the cost of goods sold in this period at KES\u00a0${amt(goods.costOfGoodsSold)}${pl.division ? ', for the whole company' : ''}.`] : []),
    ...(untraced?.large ? [`KES\u00a0${amt(untraced.in.amount)} came in and KES\u00a0${amt(untraced.out.amount)} went out that Axyon can’t trace to an income or a cost${pl.division ? ', across the whole company' : ''}. That is over 1% of the money that came in, and none of it is in the ${goods ? 'result' : 'profit'} below, which may be too high or too low because of it.`] : []),
  ];

  function exportCsv() {
    if (!pl) return;
    const rows: (string | number)[][] = [[`${goods ? 'Cash result' : 'Profit and loss'}, ${companyName}`], [`${pl.from} to ${pl.to}, ${pl.basis} basis${pl.division ? `, ${pl.division}` : ''}`], ...notices.map((n) => [n]), [], ['Section', 'Code', 'Account', 'Amount', ...(pl.compare ? ['Compare'] : [])]];
    for (const s of pl.sections) for (const a of s.accounts) rows.push([s.label, a.code, a.name, a.amount / 100, ...(pl.compare ? [(a.compare ?? 0) / 100] : [])]);
    rows.push([goods ? GOODS_RESULT : 'Profit', '', '', pl.totals.profitAfterTax / 100, ...(pl.compareTotals ? [pl.compareTotals.profitAfterTax / 100] : [])]);
    for (const a of apart) rows.push([`Not in the ${goods ? 'result' : 'profit'}${pl.division ? ', whole company' : ''}`, '', a.label, a.now / 100, ...(pl.compare ? [(a.then ?? 0) / 100] : [])]);
    for (const a of apart) for (const e of a.side?.entries ?? []) rows.push([a.label, e.date, e.memo, e.amount / 100]);
    downloadCsv(`${goods ? 'cash-result' : 'profit-and-loss'}-${pl.to}.csv`, rows);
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
        <h1 className="title">{goods ? 'Cash result' : 'Profit and loss'}</h1>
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
          {notices.map((n, i) => (
            <div key={n} className="alert alert-warning cash-notice" role="note">
              <TriangleAlert size={18} aria-hidden />
              <span>{n}{goods && i === 0 && <> <button type="button" className="link-button no-print" onClick={() => setBasis('accrual')}>Open the ordinary report</button></>}</span>
            </div>
          ))}
          <section className="card" aria-live="polite">
            <div className="small muted">{goods ? GOODS_RESULT : `${name} for the period`}</div>
            <div className="big-figure" style={{ color: profit < 0 ? 'var(--critical)' : undefined }}><span className="cur">KES</span>{amt(goods ? profit : Math.abs(profit))}</div>
            {before !== null && (
              <p className="small muted" style={{ marginTop: 4 }}>
                {before === 0 ? 'Nothing to compare with.' : `${profit >= before ? 'Up' : 'Down'} KES ${amt(Math.abs(profit - before))} on ${shortDate(pl.compare!.from)} to ${shortDate(pl.compare!.to)}.`}
              </p>
            )}
          </section>

          <section className="card" aria-busy={loading}>
            <div className="pl-line pl-dates small muted" style={{ borderBottom: 0 }}><span /><span className="num">{shortDate(pl.from)}–{shortDate(pl.to)}</span><span className="num">{pl.compare ? `${shortDate(pl.compare.from)}–${shortDate(pl.compare.to)}` : ''}</span></div>
            {pl.sections.length === 0 && <p className="muted" style={{ padding: 8 }}>Nothing posted in this period.</p>}
            {pl.sections.map((s) => (
              <div key={s.key} style={{ marginBottom: 14 }}>
                <div className="eyebrow" style={{ padding: '10px 4px 2px' }}>{s.label}</div>
                {s.accounts.map((a) => <Line key={a.code} label={a.name} now={a.amount} then={a.compare} />)}
                <Line label={`Total ${s.label.toLowerCase()}`} now={s.total} then={s.compareTotal} cls="total" />
                {s.key === 'costOfServices' && <Line label={goods ? 'Income less direct costs paid' : 'Gross profit'} now={pl.totals.grossProfit} then={pl.compareTotals?.grossProfit} cls="grand" />}
                {s.key === 'operatingExpenses' && <Line label={goods ? 'After running costs paid' : 'Operating profit'} now={pl.totals.operatingProfit} then={pl.compareTotals?.operatingProfit} cls="grand" />}
              </div>
            ))}
            {pl.sections.length > 0 && <Line label={name} now={pl.totals.profitAfterTax} then={pl.compareTotals?.profitAfterTax} cls="grand" />}
            {apart.length > 0 && (
              <div style={{ marginTop: 14 }}>
                <div className="eyebrow" style={{ padding: '10px 4px 2px' }}>Not in the {goods ? 'result' : 'profit'}{pl.division ? ', whole company' : ''}</div>
                {apart.map((a) => !a.side || a.side.count === 0 ? <Line key={a.key} label={a.label} now={a.now} then={a.then} cls="pl-apart" /> : (
                  <div key={a.key}>
                    <button type="button" className="pl-line pl-open" aria-expanded={open === a.key} aria-controls={`why-${a.key}`} onClick={() => setOpen((o) => (o === a.key ? null : a.key))}>
                      <span><ChevronRight size={16} aria-hidden /> {a.label}</span>
                      <span className="num">{amt(a.now)}</span>
                      <span className="num muted">{a.then === null ? '' : amt(a.then)}</span>
                    </button>
                    <div id={`why-${a.key}`} className="pl-entries" hidden={open !== a.key}>
                      {a.side.entries.map((e, i) => (
                        <div key={i} className="pl-line"><span><span className="muted">{shortDate(e.date)}</span> {e.memo}</span><span className="num">{amt(e.amount)}</span><span /></div>
                      ))}
                      {a.side.count > a.side.entries.length && <p>And {a.side.count - a.side.entries.length} more. Choose a shorter period to see them.</p>}
                    </div>
                  </div>
                ))}
                {untraced && <p style={{ padding: '10px 4px 0', margin: 0 }}>Not traced: the entry names no invoice, bill or pay run, so Axyon can’t tell which income or cost it belongs to.</p>}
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
