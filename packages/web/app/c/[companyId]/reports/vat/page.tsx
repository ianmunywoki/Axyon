'use client';

import { CalendarClock, Download } from 'lucide-react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useRef, useState } from 'react';
import { ErrorNote } from '@/components/ErrorNote';
import { useCompany } from '@/components/Shell';
import { SortTh } from '@/components/SortTh';
import type { VatSummaryData } from '@/lib/api';
import { todayIso } from '@/lib/money';
import { downloadCsv } from '@/lib/csv';
import { amt, shortDate } from '@/lib/periods';
import { type Column, useRowMotion, useSort } from '@/lib/sort';
import { useApi } from '@/lib/useApi';

const COLUMNS: Record<'month' | 'standard' | 'reduced' | 'zeroExempt' | 'output' | 'input' | 'withheld' | 'payable' | 'due', Column<VatSummaryData['months'][number]>> = {
  month: { value: (m) => m.month, first: 'desc' },
  standard: { value: (m) => m.standard, first: 'desc' },
  reduced: { value: (m) => m.reduced, first: 'desc' },
  zeroExempt: { value: (m) => m.zero + m.exempt, first: 'desc' },
  output: { value: (m) => m.outputVat, first: 'desc' },
  input: { value: (m) => m.inputVat, first: 'desc' },
  withheld: { value: (m) => m.withheld, first: 'desc' },
  payable: { value: (m) => m.payable, first: 'desc' },
  due: { value: (m) => m.dueDate, first: 'desc' },
};

const monthName = (ym: string) => new Date(`${ym}-01T00:00:00Z`).toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });
const daysTo = (d: string) => Math.round((Date.parse(`${d}T00:00:00Z`) - Date.parse(`${todayIso()}T00:00:00Z`)) / 86_400_000);
const sixMonthsAgo = () => {
  const t = todayIso();
  const d = new Date(Date.UTC(Number(t.slice(0, 4)), Number(t.slice(5, 7)) - 6, 1));
  return d.toISOString().slice(0, 10);
};

/** VAT month by month, as KRA's return asks for it: sales by rate, VAT charged, VAT paid, VAT clients withheld. */
export default function VatPage() {
  const { companyId } = useParams<{ companyId: string }>();
  const { companyName } = useCompany();
  const [from, setFrom] = useState(sixMonthsAgo());
  const [to, setTo] = useState(todayIso());
  const { data: v, error } = useApi<VatSummaryData>(`/v1/companies/${companyId}/reports/vat?from=${from}&to=${to}`);
  const { sorted, sort, toggle } = useSort('vat', v?.months, COLUMNS, { key: 'month', dir: 'asc' });
  const body = useRef<HTMLTableSectionElement>(null);
  useRowMotion(body, sorted.map((m) => m.month).join());
  const thisMonth = todayIso().slice(0, 7);
  // The return due next (on or after today), and the one before it.
  const due = v?.months.find((m) => m.dueDate >= todayIso()) ?? null;
  const running = due && due.month === thisMonth ? null : v?.months.find((m) => m.month === thisMonth) ?? null;
  const before = due ? v?.months.filter((m) => m.month < due.month).slice(-1)[0] ?? null : null;

  function exportCsv() {
    if (!v) return;
    const rows: (string | number)[][] = [[`VAT summary, ${companyName}`], [`${v.from} to ${v.to}`], [], ['Month', 'Sales 16%', 'Sales 8%', 'Zero-rated', 'Exempt', 'Output VAT', 'Input VAT', 'VAT withheld', 'Estimated payable', 'Due']];
    for (const m of v.months) rows.push([m.month, m.standard / 100, m.reduced / 100, m.zero / 100, m.exempt / 100, m.outputVat / 100, m.inputVat / 100, m.withheld / 100, m.payable / 100, m.dueDate]);
    downloadCsv(`vat-${v.from}-${v.to}.csv`, rows);
  }

  return (
    <main className="page page-narrow">
      <div className="stack" style={{ gap: 4 }}>
        <Link href={`/c/${companyId}/reports`} className="small no-print">← Reports</Link>
        <h1 className="title">VAT summary</h1>
        <p className="muted">{companyName} · {shortDate(from)} to {shortDate(to)}</p>
      </div>

      {due && (
        <section className="vat-hero">
          <div>
            <div className="small muted">Next return: {monthName(due.month)}{due.month === thisMonth ? ', so far' : ''}</div>
            <div className="big-figure figure"><span className="cur">KES</span>{amt(Math.max(0, due.payable))}</div>
            <div className="small" style={{ color: 'var(--ink-soft)' }}>{due.payable < 0 ? `A credit of KES\u00a0${amt(-due.payable)} carries forward` : 'Estimated to pay KRA'}</div>
          </div>
          <div className="vat-due">
            <CalendarClock size={18} aria-hidden />
            <div>
              <b>Due {shortDate(due.dueDate).replace(/ \d{4}$/, '')}</b>
              <div className="small muted">{daysTo(due.dueDate) >= 0 ? `${daysTo(due.dueDate)} days left` : `${-daysTo(due.dueDate)} days ago`}</div>
            </div>
          </div>
          {(running ?? before) && (
            <div className="vat-running">
              <div className="small muted">{running ? `${monthName(running.month)} so far` : `${monthName(before!.month)} return`}</div>
              <b className="figure">KES&nbsp;{amt((running ?? before)!.payable)}</b>
              <div className="small muted">{running ? 'Still adding up until the month ends' : `Was due ${shortDate(before!.dueDate).replace(/ \d{4}$/, '')}. Check it is filed on iTax.`}</div>
            </div>
          )}
        </section>
      )}

      <div className="report-bar no-print">
        <div className="field"><label htmlFor="from">From</label><input id="from" type="date" className="input" value={from} onChange={(e) => e.target.value && setFrom(e.target.value)} /></div>
        <div className="field"><label htmlFor="to">To</label><input id="to" type="date" className="input" value={to} max={todayIso()} onChange={(e) => e.target.value && setTo(e.target.value)} /></div>
        <div style={{ flex: 1 }} />
        <button className="btn" onClick={exportCsv} disabled={!v}><Download size={16} aria-hidden /> CSV</button>
      </div>
      <ErrorNote message={error} />

      {v && (
        <div className="table-wrap">
          <table className="table table-tight">
            <thead>
              <tr>
                <SortTh k="month" sort={sort} onSort={toggle}>Month</SortTh>
                <SortTh k="standard" sort={sort} onSort={toggle} num>Sales 16%</SortTh>
                <SortTh k="reduced" sort={sort} onSort={toggle} num>Sales 8%</SortTh>
                <SortTh k="zeroExempt" sort={sort} onSort={toggle} num>Zero and exempt</SortTh>
                <SortTh k="output" sort={sort} onSort={toggle} num>VAT charged</SortTh>
                <SortTh k="input" sort={sort} onSort={toggle} num>VAT on costs</SortTh>
                <SortTh k="withheld" sort={sort} onSort={toggle} num>Withheld by clients</SortTh>
                <SortTh k="payable" sort={sort} onSort={toggle} num>To pay</SortTh>
                <SortTh k="due" sort={sort} onSort={toggle}>Due</SortTh>
              </tr>
            </thead>
            <tbody ref={body}>
              {v.months.length === 0 && <tr><td colSpan={9} className="muted">No VAT in this period.</td></tr>}
              {sorted.map((m) => (
                <tr key={m.month} data-key={m.month} className={m.month === thisMonth ? 'vat-open' : undefined}>
                  <td style={{ whiteSpace: 'nowrap' }}>{monthName(m.month)}{m.month === thisMonth && <span className="tag" style={{ marginLeft: 6 }}>So far</span>}</td>
                  <td className="num figure">{amt(m.standard)}</td>
                  <td className="num figure">{amt(m.reduced)}</td>
                  <td className="num figure">{amt(m.zero + m.exempt)}</td>
                  <td className="num figure">{amt(m.outputVat)}</td>
                  <td className="num figure">{m.inputVat ? amt(-m.inputVat) : amt(0)}</td>
                  <td className="num figure">{m.withheld ? amt(-m.withheld) : amt(0)}</td>
                  <td className="num figure" style={{ fontWeight: 600 }}>{amt(m.payable)}</td>
                  <td className="small" style={{ whiteSpace: 'nowrap' }}>{shortDate(m.dueDate).replace(/ \d{4}$/, '')}</td>
                </tr>
              ))}
            </tbody>
            {v.months.length > 0 && (
              <tfoot>
                <tr><td>Total</td><td /><td /><td /><td className="num figure">{amt(v.totals.outputVat)}</td><td className="num figure">{amt(-v.totals.inputVat)}</td><td className="num figure">{amt(-v.totals.withheld)}</td><td className="num figure">{amt(v.totals.payable)}</td><td /></tr>
              </tfoot>
            )}
          </table>
        </div>
      )}
      <p className="small muted">An estimate from your books to prepare the iTax return. VAT clients withheld (2%) counts against what you owe once their certificate is in. File and pay by the 20th of the next month.</p>
    </main>
  );
}
