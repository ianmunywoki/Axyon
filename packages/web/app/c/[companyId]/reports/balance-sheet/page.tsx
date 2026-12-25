'use client';

import { ChevronRight, Download, Printer } from 'lucide-react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useState } from 'react';
import { ErrorNote } from '@/components/ErrorNote';
import { useCompany } from '@/components/Shell';
import type { BalanceSheetData, BsGroup } from '@/lib/api';
import { todayIso, formatMoney } from '@/lib/money';
import { downloadCsv } from '@/lib/csv';
import { amt, shortDate } from '@/lib/periods';
import { useApi } from '@/lib/useApi';

/** What the company owns, what it owes, and what is left for the owners, on one date. */
export default function BalanceSheetPage() {
  const { companyId } = useParams<{ companyId: string }>();
  const { companyName } = useCompany();
  const [asOf, setAsOf] = useState(todayIso());
  const { data: bs, error, loading } = useApi<BalanceSheetData>(`/v1/companies/${companyId}/reports/balance-sheet?asOf=${asOf}`);

  function exportCsv() {
    if (!bs) return;
    const rows: (string | number)[][] = [[`Balance sheet, ${companyName}`], [`As at ${bs.asOf}`], [], ['Section', 'Line', 'Code', 'Account', 'Amount']];
    const add = (label: string, groups: BsGroup[]) => {
      for (const g of groups) {
        if (!g.accounts.length) rows.push([label, g.line, '', '', g.total / 100]);
        for (const a of g.accounts) rows.push([label, g.line, a.code, a.name, a.amount / 100]);
      }
    };
    add('Assets', bs.assets);
    add('Liabilities', bs.liabilities);
    add('Equity', bs.equity);
    downloadCsv(`balance-sheet-${bs.asOf}.csv`, rows);
  }

  const owe = bs ? bs.totals.liabilities : 0;
  const own = bs ? bs.totals.assets : 0;
  const scale = Math.max(1, own, owe + (bs?.totals.equity ?? 0));

  return (
    <main className="page page-narrow">
      <div className="stack" style={{ gap: 4 }}>
        <Link href={`/c/${companyId}/reports`} className="small no-print">← Reports</Link>
        <h1 className="title">Balance sheet</h1>
        <p className="muted">{companyName} · as at {shortDate(asOf)}</p>
      </div>

      <div className="report-bar no-print">
        <div className="field"><label htmlFor="asof">As at</label><input id="asof" type="date" className="input" value={asOf} max={todayIso()} onChange={(e) => e.target.value && setAsOf(e.target.value)} /></div>
        <div style={{ flex: 1 }} />
        <div className="row" style={{ gap: 10 }}>
          <button className="btn" onClick={exportCsv} disabled={!bs}><Download size={16} aria-hidden /> CSV</button>
          <button className="btn" onClick={() => window.print()}><Printer size={16} aria-hidden /> Print</button>
        </div>
      </div>
      <ErrorNote message={error} />

      {bs && (
        <>
          <section className="bs-hero" aria-label="Summary">
            <div className="bs-col">
              <span className="small muted">You own</span>
              <b className="figure">KES&nbsp;{amt(own)}</b>
              <div className="bs-bar"><span style={{ width: `${(own / scale) * 100}%`, background: 'var(--axis)' }} /></div>
            </div>
            <div className="bs-col">
              <span className="small muted">You owe, and the owners’ share</span>
              <b className="figure">KES&nbsp;{amt(owe + bs.totals.equity)}</b>
              <div className="bs-bar">
                <span style={{ width: `${(Math.max(0, owe) / scale) * 100}%`, background: 'var(--critical)' }} title="Liabilities" />
                <span style={{ width: `${(Math.max(0, bs.totals.equity) / scale) * 100}%`, background: 'var(--success)' }} title="Equity" />
              </div>
            </div>
            <div className="bs-check">
              {bs.balanced ? <span className="tag tag-success">Balances</span> : <span className="tag tag-critical">Out by KES&nbsp;{amt(bs.totals.assets - bs.totals.liabilities - bs.totals.equity)}</span>}
              <span className="small muted">Liabilities <b className="figure" style={{ color: 'var(--critical)' }}>{amt(owe)}</b> · equity <b className="figure" style={{ color: 'var(--success)' }}>{amt(bs.totals.equity)}</b></span>
            </div>
          </section>

          <div className="card" style={{ padding: '8px 22px 14px' }} aria-busy={loading}>
            <Section title="Assets" groups={bs.assets} total={bs.totals.assets} totalLabel="Total assets" />
            <Section title="Liabilities" groups={bs.liabilities} total={bs.totals.liabilities} totalLabel="Total liabilities" />
            <Section title="Equity" groups={bs.equity} total={bs.totals.equity} totalLabel="Total equity" />
            <div className="pl-line pl-two grand"><span>Liabilities and equity</span><span className="num">{amt(bs.totals.liabilities + bs.totals.equity)}</span></div>
          </div>
          <p className="small muted">Profit since the last year-end close shows as its own equity line until the year is closed into retained earnings.</p>
        </>
      )}
    </main>
  );
}

function Section({ title, groups, total, totalLabel }: { title: string; groups: BsGroup[]; total: number; totalLabel: string }) {
  const [open, setOpen] = useState<Record<string, boolean>>({});
  return (
    <section style={{ marginTop: 14 }}>
      <h2 className="eyebrow" style={{ padding: '6px 4px' }}>{title}</h2>
      {groups.length === 0 && <div className="pl-line pl-two muted"><span>Nothing yet</span><span /></div>}
      {groups.map((g) => (
        <div key={g.line}>
          <button className="pl-line pl-two bs-group" aria-expanded={!!open[g.line]} disabled={!g.accounts.length} onClick={() => setOpen((o) => ({ ...o, [g.line]: !o[g.line] }))}>
            <span>{g.accounts.length > 0 && <ChevronRight size={14} aria-hidden className="bs-chev" />} {g.line}</span>
            <span className="num">{amt(g.total)}</span>
          </button>
          {open[g.line] && g.accounts.map((a) => (
            <div key={a.code} className="pl-line pl-two bs-account"><span><span className="mono muted">{a.code}</span> {a.name}{a.foreign && <span className="small muted figure" style={{ display: 'block' }}>Holds {formatMoney(a.foreign.amount, a.foreign.currency)}</span>}</span><span className="num muted">{amt(a.amount)}</span></div>
          ))}
        </div>
      ))}
      <div className="pl-line pl-two total"><span>{totalLabel}</span><span className="num">{amt(total)}</span></div>
    </section>
  );
}
