'use client';

import { Download } from 'lucide-react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useState } from 'react';
import { ErrorNote } from '@/components/ErrorNote';
import { useCompany } from '@/components/Shell';
import { todayIso, formatMoney } from '@/lib/money';
import { downloadCsv } from '@/lib/csv';
import { amt, shortDate } from '@/lib/periods';
import { useApi } from '@/lib/useApi';
import { useWidth } from '@/lib/useWidth';

interface CashFlow {
  from: string;
  to: string;
  opening: number;
  closing: number;
  months: { month: string; clients: number; suppliers: number; payroll: number; transfers: number; other: number; in: number; out: number; opening: number; net: number; closing: number }[];
  totals: { clients: number; suppliers: number; payroll: number; transfers: number; other: number };
  accounts: { code: string; name: string; balance: number; foreign?: { currency: string; amount: number } }[];
}

const monthShort = (ym: string) => new Date(`${ym}-01T00:00:00Z`).toLocaleDateString('en-GB', { month: 'short', timeZone: 'UTC' });
const monthLong = (ym: string) => new Date(`${ym}-01T00:00:00Z`).toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });
const sixMonths = () => {
  const t = todayIso();
  return new Date(Date.UTC(Number(t.slice(0, 4)), Number(t.slice(5, 7)) - 6, 1)).toISOString().slice(0, 10);
};

/** Where the cash went: money in from clients, out to suppliers and others, month by month. */
export default function CashFlowPage() {
  const { companyId } = useParams<{ companyId: string }>();
  const { companyName } = useCompany();
  const [from, setFrom] = useState(sixMonths());
  const [to, setTo] = useState(todayIso());
  const { data: cf, error } = useApi<CashFlow>(`/v1/companies/${companyId}/reports/cash-flow?from=${from}&to=${to}`);

  function exportCsv() {
    if (!cf) return;
    const rows: (string | number)[][] = [[`Cash flow, ${companyName}`], [`${cf.from} to ${cf.to}`], [], ['Month', 'Opening', 'From clients', 'To suppliers', 'Payroll', 'Fees and transfers', 'Other', 'Closing']];
    for (const m of cf.months) rows.push([m.month, m.opening / 100, m.clients / 100, m.suppliers / 100, m.payroll / 100, m.transfers / 100, m.other / 100, m.closing / 100]);
    downloadCsv(`cash-flow-${cf.from}-${cf.to}.csv`, rows);
  }

  const lines = cf ? ([
    ['From clients', 'clients'], ['To suppliers', 'suppliers'], ['Payroll', 'payroll'], ['Payment fees and transfers', 'transfers'], ['Other (journals, owner money, tax)', 'other'],
  ] as const).filter(([, k]) => cf.months.some((m) => m[k] !== 0)) : [];

  return (
    <main className="page page-narrow">
      <div className="stack" style={{ gap: 4 }}>
        <Link href={`/c/${companyId}/reports`} className="small no-print">← Reports</Link>
        <h1 className="title">Cash flow</h1>
        <p className="muted">{companyName} · {shortDate(from)} to {shortDate(to)} · bank, M-Pesa, Paystack and petty cash together</p>
      </div>
      <div className="report-bar no-print">
        <div className="field"><label htmlFor="from">From</label><input id="from" type="date" className="input" value={from} onChange={(e) => e.target.value && setFrom(e.target.value)} /></div>
        <div className="field"><label htmlFor="to">To</label><input id="to" type="date" className="input" value={to} max={todayIso()} onChange={(e) => e.target.value && setTo(e.target.value)} /></div>
        <div style={{ flex: 1 }} />
        <button className="btn" onClick={exportCsv} disabled={!cf}><Download size={16} aria-hidden /> CSV</button>
      </div>
      <ErrorNote message={error} />
      {cf && (
        <>
          <section className="card stack" style={{ gap: 14 }}>
            <div className="row" style={{ gap: 32, flexWrap: 'wrap', alignItems: 'flex-end' }}>
              <div><div className="small muted">Cash at {shortDate(cf.to)}</div><div className="big-figure"><span className="cur">KES</span>{amt(cf.closing)}</div></div>
              <div><div className="small muted">Change in the period</div><div className="figure" style={{ fontSize: 22, fontWeight: 600, color: cf.closing - cf.opening < 0 ? 'var(--critical)' : 'var(--success)' }}>{cf.closing - cf.opening >= 0 ? '+' : ''}{amt(cf.closing - cf.opening)}</div></div>
              <div className="row" style={{ gap: 14, marginLeft: 'auto' }}>
                <span className="legend"><i style={{ background: 'var(--axis)' }} /> In</span>
                <span className="legend"><i style={{ background: 'var(--critical)', opacity: 0.7 }} /> Out</span>
                <span className="legend"><i style={{ background: 'var(--ink)', height: 2 }} /> Cash at month end</span>
              </div>
            </div>
            <FlowChart months={cf.months} />
          </section>

          <div className="table-wrap">
            <table className="table">
              <thead><tr><th>Month</th>{cf.months.map((m) => <th key={m.month} className="num">{monthShort(m.month)}</th>)}<th className="num">Total</th></tr></thead>
              <tbody>
                <tr className="muted"><td>Opening cash</td>{cf.months.map((m) => <td key={m.month} className="num figure">{amt(m.opening)}</td>)}<td className="num figure">{amt(cf.opening)}</td></tr>
                {lines.map(([label, k]) => (
                  <tr key={k}><td>{label}</td>{cf.months.map((m) => <td key={m.month} className="num figure" style={m[k] < 0 ? { color: 'var(--critical)' } : undefined}>{m[k] ? amt(m[k]) : '–'}</td>)}<td className="num figure" style={{ fontWeight: 600 }}>{amt(cf.totals[k])}</td></tr>
                ))}
                <tr style={{ fontWeight: 600 }}><td>Closing cash</td>{cf.months.map((m) => <td key={m.month} className="num figure">{amt(m.closing)}</td>)}<td className="num figure">{amt(cf.closing)}</td></tr>
              </tbody>
            </table>
          </div>

          <section className="stack" style={{ gap: 8 }}>
            <h2 className="heading">Where the cash is, {shortDate(cf.to)}</h2>
            <div className="stat-strip stat-strip-4">
              {cf.accounts.map((a) => (
                <div key={a.code}><span className="small muted">{a.name}</span><b className="figure" style={{ color: a.balance < 0 ? 'var(--critical)' : undefined }}>KES&nbsp;{amt(a.balance)}</b><span className="small muted mono">{a.code}</span>{a.foreign && <span className="small muted figure">{formatMoney(a.foreign.amount, a.foreign.currency)}</span>}</div>
              ))}
            </div>
            {cf.accounts.some((a) => a.balance < 0) && <p className="small muted">A cash account below zero usually means a payment was recorded from the wrong account, or money moved between accounts without a journal. Check with your accountant.</p>}
          </section>
          <p className="small muted">From what’s recorded in Axyon. {monthLong(cf.months[0]?.month ?? cf.from.slice(0, 7))} onwards. Paystack payouts to your bank move money between your own accounts, so only their fees count as money out.</p>
        </>
      )}
    </main>
  );
}

function FlowChart({ months }: { months: CashFlow['months'] }) {
  const [box, W] = useWidth<HTMLDivElement>(700);
  // Two bands, each on its own scale: the balance (millions) above, the month's in and out
  // (hundreds of thousands) below. On one scale the bars would flatten to slivers.
  const H = 300;
  const pad = { l: 12, r: 12, t: 22, b: 28 };
  const line = { top: pad.t, h: 82 };
  const bars = { top: pad.t + line.h + 26, h: H - pad.b - (pad.t + line.h + 26) };
  const slot = (W - pad.l - pad.r) / Math.max(1, months.length);
  const cx = (i: number) => pad.l + slot * i + slot / 2;
  const closings = months.map((m) => m.closing);
  const lo = closings.length ? Math.min(...closings) : 0;
  const hi = closings.length ? Math.max(...closings) : 0;
  const span = hi - lo || Math.max(1, Math.abs(hi));
  const yL = (v: number) => line.top + (1 - (v - lo) / span) * line.h;
  const flowTop = Math.max(1, ...months.map((m) => Math.max(m.in, m.out)));
  const zero = bars.top + bars.h / 2;
  const yB = (v: number) => zero - (v / flowTop) * (bars.h / 2);
  const bw = Math.max(6, Math.min(26, slot * 0.26));
  const path = months.map((m, i) => `${i ? 'L' : 'M'}${cx(i)},${yL(m.closing)}`).join(' ');
  const area = months.length ? `${path} L${cx(months.length - 1)},${line.top + line.h} L${cx(0)},${line.top + line.h} Z` : '';
  const last = months.length - 1;
  const compact = (v: number) => {
    const k = Math.abs(v) / 100;
    const t = k >= 1e6 ? `${(k / 1e6).toFixed(2)}M` : k >= 1e3 ? `${Math.round(k / 1e3)}K` : `${Math.round(k)}`;
    return v < 0 ? `−${t}` : t;
  };
  return (
    <div ref={box}>
      <svg width={W} height={H} viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Cash at each month end, and cash in and out by month" style={{ display: 'block', width: '100%', height: H }}>
        <defs>
          <linearGradient id="cf-area" x1="0" x2="0" y1="0" y2="1">
            <stop offset="0" stopColor="var(--axis)" stopOpacity={0.16} />
            <stop offset="1" stopColor="var(--axis)" stopOpacity={0} />
          </linearGradient>
        </defs>
        {area && <path d={area} fill="url(#cf-area)" />}
        <path d={path} fill="none" stroke="var(--ink)" strokeWidth={2} strokeLinejoin="round" />
        {months.map((m, i) => (
          <circle key={m.month} cx={cx(i)} cy={yL(m.closing)} r={i === last ? 4.5 : 3.5} fill={i === last ? 'var(--ink)' : 'var(--surface-raised)'} stroke="var(--ink)" strokeWidth={2}>
            <title>{`End of ${monthShort(m.month)}: KES\u00a0${amt(m.closing)}`}</title>
          </circle>
        ))}
        {last >= 0 && (
          // Below the last point when the line comes down into it, above when it climbs: never on the line.
          <text x={cx(last) - (last === 0 ? 0 : 8)} y={yL(months[last]!.closing) + (last > 0 && months[last]!.closing < months[last - 1]!.closing ? 20 : -10)}
            textAnchor={last === 0 ? 'middle' : 'end'} fontSize="12" fontWeight={600} fill="var(--ink)">
            {compact(months[last]!.closing)}
          </text>
        )}
        <line x1={pad.l} x2={W - pad.r} y1={zero} y2={zero} stroke="var(--line-strong)" />
        {months.map((m, i) => (
          <g key={m.month}>
            <rect x={cx(i) - bw - 2} y={yB(m.in)} width={bw} height={Math.max(m.in > 0 ? 2 : 0, zero - yB(m.in))} rx={4} fill="var(--axis)">
              <title>{`${monthShort(m.month)}: in KES\u00a0${amt(m.in)}`}</title>
            </rect>
            <rect x={cx(i) + 2} y={zero} width={bw} height={Math.max(m.out > 0 ? 2 : 0, yB(-m.out) - zero)} rx={4} fill="var(--critical)" fillOpacity={0.75}>
              <title>{`${monthShort(m.month)}: out KES\u00a0${amt(m.out)}`}</title>
            </rect>
            <text x={cx(i)} y={H - 8} textAnchor="middle" fontSize="11" fill="var(--ink-muted)">{monthShort(m.month)}</text>
          </g>
        ))}
      </svg>
    </div>
  );
}
